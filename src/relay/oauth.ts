/**
 * OAuth 2.1 authorization server for the relay, implementing the MCP SDK's
 * OAuthServerProvider so the SDK's router serves the standard endpoints
 * (metadata, dynamic client registration, authorize, token, revoke) and does
 * PKCE verification.
 *
 * Single owner, single scope. What this adds on top of the SDK:
 *   - Registration only for redirect URIs on an allowlist (Claude's callback by
 *     default), and a cap on registered clients.
 *   - A consent page that requires the owner passphrase (scrypt-hashed in
 *     config), with a lockout after repeated failures.
 *   - Opaque 256-bit tokens, stored only as SHA-256 digests. A confidential
 *     client's secret is stored the same way and checked in constant time
 *     (checkClientSecret), so the state file holds no usable credential.
 *   - Codes: 60 seconds, single use, bound to client, redirect URI, PKCE
 *     challenge and resource. Reuse revokes everything issued from the code.
 *   - Access tokens: 1 hour, memory only. Refresh tokens: 30 days, rotated on
 *     every use; presenting a rotated-away token revokes the whole family.
 *   - Every token is bound to the relay's /mcp resource (RFC 8707), and /mcp
 *     checks that binding (server.ts).
 *   - One scope per relay, configurable, so two relays never grant the same one.
 */

import type { Response } from "express";

import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";

import { renderConsentPage, setConsentHeaders } from "./consent.js";
import { randomToken, safeEqual, sha256, sha256Hex, verifyPassphrase } from "./crypto.js";
import { RELAY_SCOPE } from "./config.js";
import type { RelayStateData, StateStore } from "./store.js";

const CODE_TTL_MS = 60_000;
const PENDING_TTL_MS = 10 * 60_000;
const USED_CODE_TTL_MS = 10 * 60_000;
const MAX_PENDING = 50;
export const LOCKOUT_WINDOW_MS = 15 * 60_000;
export const LOCKOUT_FAILURES = 5;

export interface RelayOAuthOptions {
  publicUrl: URL;
  resourceUrl: URL;
  redirectUris: string[];
  ownerPassphraseHash: string;
  /** What the relay fronts, for the consent page; default "Things". */
  serviceName?: string;
  /** What a client may do, for the consent page. */
  consentPurpose?: string;
  /** The one scope this relay grants; default RELAY_SCOPE. */
  scope?: string;
  accessTokenTtlSec: number;
  refreshTokenTtlSec: number;
  maxClients: number;
  store: StateStore;
  /** Milliseconds since epoch; injectable for tests. */
  now?: () => number;
}

interface PendingConsent {
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  state: string | undefined;
  scopes: string[];
  resource: string;
  expiresAt: number;
}

interface CodeRecord {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  resource: string;
  expiresAt: number;
}

interface AccessRecord {
  clientId: string;
  familyId: string;
  scopes: string[];
  resource: string;
  /** Seconds since epoch. */
  expiresAt: number;
}

export type ConsentOutcome =
  | { kind: "redirect"; location: string }
  | { kind: "page"; status: number; html: string }
  | { kind: "error"; status: number; message: string };

const ALLOWED_AUTH_METHODS = new Set(["none", "client_secret_post", "client_secret_basic"]);
const ALLOWED_GRANTS = new Set(["authorization_code", "refresh_token"]);

/**
 * Marks a stored client secret as a digest. The SDK's client authentication
 * compares the stored value to the request's with plain equality, so the relay
 * checks the presented secret against the digest first and then hands the SDK
 * the digest (checkClientSecret); a client presenting the digest itself fails
 * that first check.
 */
export const CLIENT_SECRET_DIGEST_PREFIX = "sha256:";

function digestSecret(secret: string): string {
  return `${CLIENT_SECRET_DIGEST_PREFIX}${sha256Hex(secret)}`;
}

/** The outcome of checking a token or revocation request's client secret. */
export type ClientSecretCheck =
  | { kind: "skip" }
  | { kind: "ok"; storedSecret: string }
  | { kind: "invalid" };

function normalizeUri(uri: string): string {
  return new URL(uri).href;
}

export class RelayOAuthProvider implements OAuthServerProvider {
  private readonly opts: RelayOAuthOptions;
  private readonly now: () => number;
  private readonly allowedRedirects: Set<string>;
  private readonly scope: string;
  private state: RelayStateData;

  private readonly pending = new Map<string, PendingConsent>();
  private readonly codes = new Map<string, CodeRecord>();
  private readonly usedCodes = new Map<string, { familyId: string; expiresAt: number }>();
  private readonly access = new Map<string, AccessRecord>();
  private failures: number[] = [];
  private verifying = false;

  constructor(opts: RelayOAuthOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
    this.allowedRedirects = new Set(opts.redirectUris.map(normalizeUri));
    this.scope = opts.scope ?? RELAY_SCOPE;
    this.state = opts.store.load();
    // State written before secrets were digested holds them in cleartext.
    let migrated = false;
    for (const client of Object.values(this.state.clients)) {
      if (client.client_secret && !client.client_secret.startsWith(CLIENT_SECRET_DIGEST_PREFIX)) {
        client.client_secret = digestSecret(client.client_secret);
        migrated = true;
      }
    }
    if (migrated) this.persist();
  }

  /**
   * Checks the client secret on a token or revocation request before the SDK's
   * own client authentication runs. "skip" leaves the request to the SDK (no
   * client id, an unknown client, a public client, or no secret presented);
   * "ok" means the secret matched and the SDK should be given storedSecret in
   * its place; "invalid" means refuse the request.
   */
  checkClientSecret(clientId: unknown, presented: unknown): ClientSecretCheck {
    if (typeof clientId !== "string") return { kind: "skip" };
    const stored = this.liveClient(clientId)?.client_secret;
    if (!stored || typeof presented !== "string") return { kind: "skip" };
    const expected = Buffer.from(stored.slice(CLIENT_SECRET_DIGEST_PREFIX.length), "hex");
    const ok =
      stored.startsWith(CLIENT_SECRET_DIGEST_PREFIX) && expected.length === 32 && safeEqual(sha256(presented), expected);
    return ok ? { kind: "ok", storedSecret: stored } : { kind: "invalid" };
  }

  /** The configured service name and purpose, for the consent page. */
  private consentText(): { serviceName?: string; purpose?: string } {
    return {
      ...(this.opts.serviceName === undefined ? {} : { serviceName: this.opts.serviceName }),
      ...(this.opts.consentPurpose === undefined ? {} : { purpose: this.opts.consentPurpose }),
    };
  }

  // ------------------------------------------------------------- clients ---

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (clientId: string) => this.liveClient(clientId),
      registerClient: (client) => this.registerClient(client),
    };
  }

  /**
   * A registered client, but only while every redirect URI it registered is
   * still on THINGS_RELAY_REDIRECT_URIS. Taking a URI off that allowlist cuts
   * off the clients that registered it: they can no longer authorize, refresh
   * or use their access tokens.
   */
  private liveClient(clientId: string): OAuthClientInformationFull | undefined {
    const client = this.state.clients[clientId];
    if (!client) return undefined;
    return client.redirect_uris.every((u) => this.allowedRedirects.has(normalizeUri(String(u)))) ? client : undefined;
  }

  private registerClient(
    client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at"> &
      Partial<Pick<OAuthClientInformationFull, "client_id" | "client_id_issued_at">>,
  ): OAuthClientInformationFull {
    const uris = client.redirect_uris.map(String);
    if (uris.length === 0 || !uris.every((u) => this.allowedRedirects.has(normalizeUri(u)))) {
      throw new InvalidClientMetadataError("redirect_uris must be on this relay's allowlist");
    }
    const method = client.token_endpoint_auth_method ?? "client_secret_basic";
    if (!ALLOWED_AUTH_METHODS.has(method)) {
      throw new InvalidClientMetadataError(`token_endpoint_auth_method ${method} is not supported`);
    }
    const grants = client.grant_types ?? ["authorization_code", "refresh_token"];
    if (!grants.every((g) => ALLOWED_GRANTS.has(g))) {
      throw new InvalidClientMetadataError("only authorization_code and refresh_token grants are supported");
    }
    if (client.response_types && !client.response_types.every((t) => t === "code")) {
      throw new InvalidClientMetadataError("only the code response type is supported");
    }
    if (!client.client_id) {
      throw new InvalidClientMetadataError("registration did not produce a client id");
    }

    this.prune();
    this.makeRoomForClient();

    const registered = {
      ...client,
      client_id: client.client_id,
      client_name: client.client_name?.slice(0, 100),
      redirect_uris: uris,
      grant_types: grants,
      response_types: ["code"],
      token_endpoint_auth_method: method,
      scope: this.scope,
      // A secret that silently expired would break refresh for a long-lived
      // connector. Refresh-token lifetime already bounds the grant.
      ...(client.client_secret ? { client_secret_expires_at: 0 } : {}),
    } as OAuthClientInformationFull;
    // Store only the secret's digest; the client gets the secret once, in the
    // registration response.
    this.state.clients[registered.client_id] = registered.client_secret
      ? { ...registered, client_secret: digestSecret(registered.client_secret) }
      : registered;
    this.persist();
    return registered;
  }

  /** Evict the oldest client with no live refresh family; refuse if none qualifies. */
  private makeRoomForClient(): void {
    const ids = Object.keys(this.state.clients);
    if (ids.length < this.opts.maxClients) return;
    const evictable = ids
      .filter((id) => !this.hasLiveFamily(id))
      .sort(
        (a, b) =>
          (this.state.clients[a]?.client_id_issued_at ?? 0) - (this.state.clients[b]?.client_id_issued_at ?? 0),
      );
    const victim = evictable[0];
    if (!victim) throw new InvalidClientMetadataError("client registration limit reached");
    delete this.state.clients[victim];
  }

  private hasLiveFamily(clientId: string): boolean {
    return Object.values(this.state.refreshTokens).some((r) => r.clientId === clientId);
  }

  // ------------------------------------------------------- authorization ---

  private resolveResource(resource: URL | string | undefined): string {
    const expected = this.opts.resourceUrl.href;
    if (resource === undefined) return expected;
    const href = new URL(String(resource)).href.replace(/#.*$/, "");
    if (href === expected || href === this.opts.publicUrl.href) return expected;
    throw new InvalidTargetError("resource is not this relay's MCP endpoint");
  }

  private resolveScopes(scopes: string[] | undefined): string[] {
    if (!scopes || scopes.length === 0) return [this.scope];
    if (!scopes.every((s) => s === this.scope)) {
      throw new InvalidScopeError(`only the "${this.scope}" scope is available`);
    }
    return [this.scope];
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const resource = this.resolveResource(params.resource);
    const scopes = this.resolveScopes(params.scopes);
    this.prune();
    while (this.pending.size >= MAX_PENDING) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
    const pendingId = randomToken();
    this.pending.set(pendingId, {
      clientId: client.client_id,
      clientName: client.client_name ?? client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
      scopes,
      resource,
      expiresAt: this.now() + PENDING_TTL_MS,
    });
    setConsentHeaders(res, this.opts.redirectUris);
    res
      .status(200)
      .type("html")
      .send(renderConsentPage({
          pendingId,
          clientName: client.client_name ?? "",
          redirectUri: params.redirectUri,
          ...this.consentText(),
        }));
  }

  /** Whether the consent form is locked after repeated wrong passphrases. */
  isLockedOut(): boolean {
    this.prune();
    return this.failures.length >= LOCKOUT_FAILURES;
  }

  /**
   * Answer the consent form. Deny redirects with access_denied. Allow checks
   * the passphrase; a wrong one re-renders the page and counts toward the
   * lockout, a right one redirects to the client with a single-use code.
   */
  async completeConsent(pendingId: string, passphrase: string, allow: boolean): Promise<ConsentOutcome> {
    this.prune();
    const p = this.pending.get(pendingId);
    if (!p) {
      return { kind: "error", status: 400, message: "This sign-in request has expired. Start again from Claude." };
    }

    if (!allow) {
      this.pending.delete(pendingId);
      return { kind: "redirect", location: this.redirectWith(p, { error: "access_denied" }) };
    }

    const page = (status: number, message: string): ConsentOutcome => ({
      kind: "page",
      status,
      html: renderConsentPage({ pendingId, clientName: p.clientName, redirectUri: p.redirectUri, message, ...this.consentText() }),
    });

    if (this.failures.length >= LOCKOUT_FAILURES) {
      return page(429, "Too many wrong passphrases. Wait 15 minutes, then try again.");
    }
    if (this.verifying) return page(429, "Another attempt is being checked. Try again in a moment.");

    this.verifying = true;
    let ok = false;
    try {
      ok = passphrase.length > 0 && passphrase.length <= 1024 && (await verifyPassphrase(passphrase, this.opts.ownerPassphraseHash));
    } finally {
      this.verifying = false;
    }
    if (!ok) {
      this.failures.push(this.now());
      return page(401, "That passphrase is not right.");
    }

    this.failures = [];
    this.pending.delete(pendingId);
    const code = randomToken("trc_");
    this.codes.set(sha256Hex(code), {
      clientId: p.clientId,
      redirectUri: p.redirectUri,
      codeChallenge: p.codeChallenge,
      scopes: p.scopes,
      resource: p.resource,
      expiresAt: this.now() + CODE_TTL_MS,
    });
    return { kind: "redirect", location: this.redirectWith(p, { code }) };
  }

  private redirectWith(p: PendingConsent, params: Record<string, string>): string {
    const url = new URL(p.redirectUri);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    if (p.state !== undefined) url.searchParams.set("state", p.state);
    url.searchParams.set("iss", this.opts.publicUrl.href);
    return url.href;
  }

  // ---------------------------------------------------------------- codes ---

  private takeCode(client: OAuthClientInformationFull, code: string, consume: boolean): CodeRecord {
    this.prune();
    const h = sha256Hex(code);
    const rec = this.codes.get(h);
    if (!rec) {
      const used = this.usedCodes.get(h);
      if (used) {
        this.revokeFamily(used.familyId);
        this.persist();
        throw new InvalidGrantError("authorization code was already used");
      }
      throw new InvalidGrantError("invalid or expired authorization code");
    }
    if (rec.clientId !== client.client_id) {
      this.codes.delete(h);
      throw new InvalidGrantError("authorization code was issued to another client");
    }
    if (consume) this.codes.delete(h);
    return rec;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    return this.takeCode(client, authorizationCode, false).codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const rec = this.takeCode(client, authorizationCode, true);
    if (redirectUri !== undefined && redirectUri !== rec.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match the authorization request");
    }
    if (resource !== undefined && this.resolveResource(resource) !== rec.resource) {
      throw new InvalidTargetError("resource does not match the authorization request");
    }
    const familyId = randomToken();
    this.usedCodes.set(sha256Hex(authorizationCode), { familyId, expiresAt: this.now() + USED_CODE_TTL_MS });
    const tokens = this.issue(client.client_id, familyId, rec.scopes, rec.resource);
    this.persist();
    return tokens;
  }

  // --------------------------------------------------------------- tokens ---

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    this.prune();
    const h = sha256Hex(refreshToken);
    const rec = this.state.refreshTokens[h];
    if (!rec) {
      const used = this.state.usedRefreshTokens[h];
      if (used) {
        this.revokeFamily(used.familyId);
        this.persist();
        throw new InvalidGrantError("refresh token was already used; sign in again");
      }
      throw new InvalidGrantError("invalid or expired refresh token");
    }
    if (rec.clientId !== client.client_id) {
      this.revokeFamily(rec.familyId);
      this.persist();
      throw new InvalidGrantError("refresh token was issued to another client");
    }
    const granted = scopes && scopes.length > 0 ? scopes : rec.scopes;
    if (!granted.every((s) => rec.scopes.includes(s))) {
      throw new InvalidScopeError("requested scope exceeds the original grant");
    }
    if (resource !== undefined && this.resolveResource(resource) !== rec.resource) {
      throw new InvalidTargetError("resource does not match the original grant");
    }

    delete this.state.refreshTokens[h];
    this.state.usedRefreshTokens[h] = { familyId: rec.familyId, expiresAt: rec.expiresAt };
    const tokens = this.issue(client.client_id, rec.familyId, granted, rec.resource);
    this.persist();
    return tokens;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const rec = this.access.get(sha256Hex(token));
    const nowSec = Math.floor(this.now() / 1000);
    if (!rec || rec.expiresAt <= nowSec || !this.liveClient(rec.clientId)) {
      throw new InvalidTokenError("invalid or expired access token");
    }
    return {
      token,
      clientId: rec.clientId,
      scopes: rec.scopes,
      expiresAt: rec.expiresAt,
      resource: new URL(rec.resource),
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const h = sha256Hex(request.token);
    const familyId =
      (this.access.get(h)?.clientId === client.client_id ? this.access.get(h)?.familyId : undefined) ??
      (this.state.refreshTokens[h]?.clientId === client.client_id ? this.state.refreshTokens[h]?.familyId : undefined);
    if (familyId) {
      this.revokeFamily(familyId);
      this.persist();
    }
  }

  private issue(clientId: string, familyId: string, scopes: string[], resource: string): OAuthTokens {
    const nowSec = Math.floor(this.now() / 1000);
    const accessToken = randomToken("tra_");
    const refreshToken = randomToken("trr_");
    this.access.set(sha256Hex(accessToken), {
      clientId,
      familyId,
      scopes,
      resource,
      expiresAt: nowSec + this.opts.accessTokenTtlSec,
    });
    this.state.refreshTokens[sha256Hex(refreshToken)] = {
      clientId,
      familyId,
      scopes,
      resource,
      expiresAt: nowSec + this.opts.refreshTokenTtlSec,
    };
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: this.opts.accessTokenTtlSec,
      scope: scopes.join(" "),
      refresh_token: refreshToken,
    };
  }

  private revokeFamily(familyId: string): void {
    for (const [h, r] of Object.entries(this.state.refreshTokens)) {
      if (r.familyId === familyId) {
        delete this.state.refreshTokens[h];
        this.state.usedRefreshTokens[h] = { familyId, expiresAt: r.expiresAt };
      }
    }
    for (const [h, r] of this.access) if (r.familyId === familyId) this.access.delete(h);
  }

  /** Revoke every token for every client. */
  revokeAll(): void {
    for (const r of Object.values(this.state.refreshTokens)) this.revokeFamily(r.familyId);
    this.access.clear();
    this.persist();
  }

  // ---------------------------------------------------------- housekeeping ---

  private prune(): void {
    const now = this.now();
    const nowSec = Math.floor(now / 1000);
    for (const [k, v] of this.pending) if (v.expiresAt <= now) this.pending.delete(k);
    for (const [k, v] of this.codes) if (v.expiresAt <= now) this.codes.delete(k);
    for (const [k, v] of this.usedCodes) if (v.expiresAt <= now) this.usedCodes.delete(k);
    for (const [k, v] of this.access) if (v.expiresAt <= nowSec) this.access.delete(k);
    for (const [k, v] of Object.entries(this.state.refreshTokens)) {
      if (v.expiresAt <= nowSec) delete this.state.refreshTokens[k];
    }
    for (const [k, v] of Object.entries(this.state.usedRefreshTokens)) {
      if (v.expiresAt <= nowSec) delete this.state.usedRefreshTokens[k];
    }
    this.failures = this.failures.filter((t) => now - t < LOCKOUT_WINDOW_MS);
  }

  private persist(): void {
    this.opts.store.save(this.state);
  }
}
