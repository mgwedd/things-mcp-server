/**
 * Relay configuration, read from the environment and from credential files.
 *
 * The relay is the internet-facing half of the split deployment (DECISIONS.md
 * D-015, D-016). It runs on a Linux host, or in a container on the Mac.
 * Either way it never loads Things code, the Keychain or the audit DB:
 * those stay with the owner's things-mcp process, which dials out to the
 * relay's agent listener.
 *
 * Environment:
 *   THINGS_RELAY_PUBLIC_URL     https origin Claude reaches, e.g. https://things.example.com
 *   THINGS_RELAY_LISTEN         public listener, default 127.0.0.1:8787 (Caddy or
 *                               Tailscale Funnel in front)
 *   THINGS_RELAY_AGENT_LISTEN   agent listener for the Mac, required: the relay's tailnet IP
 *                               on Linux, or @eth0:8788 in the Mac's container
 *   THINGS_RELAY_STATE_DIR      where clients and refresh tokens persist; defaults to
 *                               $STATE_DIRECTORY (systemd StateDirectory=)
 *   THINGS_RELAY_CREDENTIALS_DIR  directory holding the two hash files; defaults to
 *                               $CREDENTIALS_DIRECTORY (systemd LoadCredential=)
 *   THINGS_RELAY_REDIRECT_URIS  comma-separated OAuth redirect URIs that may register
 *   THINGS_RELAY_TRUST_PROXY    which proxy may set X-Forwarded-For: "loopback" (default),
 *                               "linklocal", "uniquelocal", IPs or CIDRs, or a hop count
 *                               such as "1" (the container, where Tailscale is one hop out)
 *   THINGS_RELAY_ALLOWED_CLIENTS  optional comma-separated IPs or CIDRs; when set, only
 *                               these may reach the relay's machine-facing routes. The
 *                               owner's browser pages (/authorize, /consent) stay open.
 *   THINGS_RELAY_SERVICE_NAME   what the relay fronts, as the consent page and errors name
 *                               it; default "Things". A second relay for another app on
 *                               the same Mac sets its own, so its consent page cannot be
 *                               mistaken for this one's.
 *   THINGS_RELAY_CONSENT_PURPOSE  what the client may do, finishing "wants to ... through
 *                               this relay"; default "read and change your Things to-dos".
 *   THINGS_RELAY_SCOPE          the one OAuth scope this relay grants and /mcp requires;
 *                               default "things". A second relay sets its own, so its
 *                               metadata and tokens never claim to be this one's.
 *
 * A listen address may name a network interface instead of an IP, as
 * "@eth0:8787". The relay binds that interface's first IPv4 address. This is
 * for the container, where the loopback address cannot be published to the
 * host and binding every interface is refused.
 *
 * Credential files (hashes only, never the secrets themselves):
 *   owner-passphrase-hash   output of `things-relay hash-passphrase`
 *   agent-token-hash        hex SHA-256 printed by `things-relay-token` on the Mac
 *
 * Neither file may be readable by every user (a hash can be attacked
 * offline) or writable by anyone but its owner (that would let them choose
 * the passphrase).
 */

import { readFileSync, statSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";

import { parsePassphraseHash } from "./crypto.js";

export const DEFAULT_REDIRECT_URIS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
];

/** The scope a relay grants when THINGS_RELAY_SCOPE is unset. */
export const RELAY_SCOPE = "things";

export const DEFAULT_SERVICE_NAME = "Things";
export const DEFAULT_CONSENT_PURPOSE = "read and change your Things to-dos";

export interface ListenAddress {
  host: string;
  port: number;
}

export interface RelayConfig {
  /** Origin of the relay as Claude sees it; also the OAuth issuer. */
  publicUrl: URL;
  /** The protected resource: publicUrl + /mcp. Tokens are bound to it. */
  resourceUrl: URL;
  listen: ListenAddress;
  agentListen: ListenAddress;
  stateDir: string;
  redirectUris: string[];
  /** Express "trust proxy" setting; never `true`. */
  trustProxy: TrustProxy;
  /** When set, machine-facing public routes accept only these sources. */
  allowedClients: ClientAllowlist | undefined;
  /** What the relay fronts, as the consent page, resource metadata and errors name it. */
  serviceName: string;
  /** What a client may do, as the consent page says it. */
  consentPurpose: string;
  /** The one OAuth scope this relay grants and /mcp requires. */
  scope: string;
  ownerPassphraseHash: string;
  /** SHA-256 of the Mac's agent token. */
  agentTokenHash: Buffer;
  accessTokenTtlSec: number;
  refreshTokenTtlSec: number;
  requestTimeoutMs: number;
  maxClients: number;
}

const WILDCARD_HOSTS = new Set(["0.0.0.0", "::", "[::]", ""]);

export type InterfaceTable = ReturnType<typeof networkInterfaces>;

/** First IPv4 address of a named interface, or an error naming what exists. */
export function interfaceAddress(name: string, label: string, table: InterfaceTable = networkInterfaces()): string {
  const entries = table[name];
  if (!entries) {
    throw new Error(`${label}: no network interface "${name}" (have: ${Object.keys(table).join(", ") || "none"})`);
  }
  const v4 = entries.find((e) => e.family === "IPv4");
  if (!v4) throw new Error(`${label}: interface "${name}" has no IPv4 address`);
  return v4.address;
}

/**
 * Parse `host:port`, `[v6]:port` or `@interface:port`. Refuses wildcard
 * binds and hostnames.
 */
export function parseListen(raw: string, label: string, table?: InterfaceTable): ListenAddress {
  const m = /^(?:\[([^\]]+)\]|@([A-Za-z0-9_.-]+)|([^:@]+)):(\d{1,5})$/.exec(raw.trim());
  if (!m) throw new Error(`${label}: expected host:port, got "${raw}"`);
  const host = m[2] !== undefined ? interfaceAddress(m[2], label, table) : (m[1] ?? m[3] ?? "").trim();
  const port = Number(m[4]);
  if (WILDCARD_HOSTS.has(host)) {
    throw new Error(`${label}: refusing to bind every interface (${raw}); name one address`);
  }
  if (isIP(host) === 0) {
    throw new Error(`${label}: bind to an IP address, not a hostname (${raw})`);
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`${label}: bad port in "${raw}"`);
  }
  return { host, port };
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

export function parsePublicUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`THINGS_RELAY_PUBLIC_URL is not a URL: "${raw}"`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    throw new Error("THINGS_RELAY_PUBLIC_URL must be https (http is allowed for loopback testing only)");
  }
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new Error("THINGS_RELAY_PUBLIC_URL must be a bare origin, with no path, query or credentials");
  }
  return url;
}

export function parseRedirectUris(raw: string | undefined): string[] {
  const list = (raw ?? DEFAULT_REDIRECT_URIS.join(","))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.length === 0) throw new Error("THINGS_RELAY_REDIRECT_URIS is empty");
  for (const uri of list) {
    const u = new URL(uri);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopbackHost(u.hostname))) {
      throw new Error(`redirect URI must be https: ${uri}`);
    }
    if (u.hash) throw new Error(`redirect URI must not have a fragment: ${uri}`);
  }
  return list;
}

export type TrustProxy = string | number;

const TRUST_KEYWORDS = new Set(["loopback", "linklocal", "uniquelocal"]);

/**
 * Validate THINGS_RELAY_TRUST_PROXY. `true` (trust every hop) is refused: it
 * lets any caller choose the address that rate limits and the allowlist key
 * on. A hop count is allowed from 1 to 3, for a proxy that overwrites the
 * header and sits on a private network, as Tailscale does in the container.
 */
export function parseTrustProxy(raw: string | undefined): TrustProxy {
  const value = (raw ?? "loopback").trim();
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    if (hops < 1 || hops > 3) throw new Error("THINGS_RELAY_TRUST_PROXY: a hop count must be 1, 2 or 3");
    return hops;
  }
  const parts = value.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) throw new Error("THINGS_RELAY_TRUST_PROXY is empty");
  for (const part of parts) {
    if (TRUST_KEYWORDS.has(part)) continue;
    const [addr, prefix] = part.split("/");
    if (addr !== undefined && isIP(addr) !== 0 && (prefix === undefined || /^\d{1,3}$/.test(prefix))) continue;
    throw new Error(
      `THINGS_RELAY_TRUST_PROXY: "${part}" is not loopback, linklocal, uniquelocal, an IP, a CIDR or a hop count`,
    );
  }
  return parts.join(",");
}

export interface ClientAllowlist {
  /** The entries as configured, for logs. */
  entries: string[];
  allows(address: string | undefined): boolean;
}

/** Strip the IPv4-mapped IPv6 prefix Node reports for IPv4 peers on a dual-stack socket. */
export function normalizeAddress(address: string): string {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  return m?.[1] ?? address;
}

/** Parse THINGS_RELAY_ALLOWED_CLIENTS; undefined or blank means no allowlist. */
export function parseAllowedClients(raw: string | undefined): ClientAllowlist | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const list = new BlockList();
  const entries: string[] = [];
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const [addr = "", prefixRaw] = part.split("/");
    const family = isIP(addr);
    if (family === 0) throw new Error(`THINGS_RELAY_ALLOWED_CLIENTS: "${part}" is not an IP or CIDR`);
    const type = family === 4 ? "ipv4" : "ipv6";
    if (prefixRaw === undefined) {
      list.addAddress(addr, type);
    } else {
      const prefix = Number(prefixRaw);
      const max = family === 4 ? 32 : 128;
      if (!/^\d{1,3}$/.test(prefixRaw) || prefix > max) {
        throw new Error(`THINGS_RELAY_ALLOWED_CLIENTS: bad prefix in "${part}"`);
      }
      if (prefix === 0) throw new Error(`THINGS_RELAY_ALLOWED_CLIENTS: "${part}" allows everyone; leave it unset instead`);
      list.addSubnet(addr, prefix, type);
    }
    entries.push(part);
  }
  return {
    entries,
    allows(address) {
      if (!address) return false;
      const a = normalizeAddress(address);
      const family = isIP(a);
      if (family === 0) return false;
      return list.check(a, family === 4 ? "ipv4" : "ipv6");
    },
  };
}

/**
 * A display string from the environment: plain printable text, no markup
 * characters, within a length. The consent page escapes it anyway; this keeps
 * the page readable and refuses a value that looks like an attempt at markup.
 */
function parseDisplayText(raw: string | undefined, fallback: string, name: string, max: number): string {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = raw.trim().replace(/\s+/g, " ");
  if (value.length > max) throw new Error(`${name} must be at most ${max} characters`);
  if (!/^[\p{L}\p{N} .,'()\-]+$/u.test(value)) {
    throw new Error(`${name} may use letters, digits, spaces and . , ' ( ) - only`);
  }
  return value;
}

export function parseServiceName(raw: string | undefined): string {
  return parseDisplayText(raw, DEFAULT_SERVICE_NAME, "THINGS_RELAY_SERVICE_NAME", 40);
}

export function parseConsentPurpose(raw: string | undefined): string {
  return parseDisplayText(raw, DEFAULT_CONSENT_PURPOSE, "THINGS_RELAY_CONSENT_PURPOSE", 120);
}

/**
 * The relay's OAuth scope: one RFC 6749 scope token, kept to a plain name so it
 * reads cleanly in metadata and on a client's consent screen.
 */
export function parseScope(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === "") return RELAY_SCOPE;
  const value = raw.trim();
  if (!/^[a-z][a-z0-9_.:-]{0,39}$/.test(value)) {
    throw new Error("THINGS_RELAY_SCOPE must be 1-40 characters: a lowercase letter, then a-z, 0-9, _ . : -");
  }
  return value;
}

export function parseAgentTokenHash(raw: string): Buffer {
  const hex = raw.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new Error("agent-token-hash must be 64 hex characters (a SHA-256 digest)");
  }
  return Buffer.from(hex, "hex");
}

/**
 * Refuse a path that every user can read, or that anyone but its owner can
 * write. Group read is allowed: systemd may grant the service its credentials
 * through the group bits, and on the Mac the group is the relay's own.
 * Skipped on Windows, which has no POSIX modes.
 */
export function assertOwnerOnly(path: string, what: string, platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32") return;
  const mode = statSync(path).mode & 0o777;
  if ((mode & 0o026) !== 0) {
    throw new Error(
      `${what} ${path} is open to other users (mode ${mode.toString(8).padStart(3, "0")}); ` +
        "make it private (chmod 600 for a file, 700 for a directory)",
    );
  }
}

function readCredential(dir: string, name: string): string {
  const path = join(dir, name);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`cannot read credential "${name}" from ${dir}: ${err instanceof Error ? err.message : err}`);
  }
  assertOwnerOnly(path, `credential "${name}"`);
  return raw;
}

export function loadRelayConfig(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const publicRaw = env.THINGS_RELAY_PUBLIC_URL;
  if (!publicRaw) throw new Error("THINGS_RELAY_PUBLIC_URL is required");
  const publicUrl = parsePublicUrl(publicRaw);

  const agentRaw = env.THINGS_RELAY_AGENT_LISTEN;
  if (!agentRaw) {
    throw new Error(
      "THINGS_RELAY_AGENT_LISTEN is required (the relay's tailnet address, e.g. 100.x.y.z:8788, " +
        "or 127.0.0.1:8788 when the relay runs on the Mac)",
    );
  }

  const stateDir = env.THINGS_RELAY_STATE_DIR ?? env.STATE_DIRECTORY?.split(":")[0];
  if (!stateDir) throw new Error("THINGS_RELAY_STATE_DIR (or systemd StateDirectory=) is required");

  const credDir = env.THINGS_RELAY_CREDENTIALS_DIR ?? env.CREDENTIALS_DIRECTORY;
  if (!credDir) {
    throw new Error("THINGS_RELAY_CREDENTIALS_DIR (or systemd LoadCredential=) is required");
  }
  const ownerPassphraseHash = readCredential(credDir, "owner-passphrase-hash").trim();
  parsePassphraseHash(ownerPassphraseHash);
  const agentTokenHash = parseAgentTokenHash(readCredential(credDir, "agent-token-hash"));

  return {
    publicUrl,
    resourceUrl: new URL("/mcp", publicUrl),
    listen: parseListen(env.THINGS_RELAY_LISTEN ?? "127.0.0.1:8787", "THINGS_RELAY_LISTEN"),
    agentListen: parseListen(agentRaw, "THINGS_RELAY_AGENT_LISTEN"),
    stateDir,
    redirectUris: parseRedirectUris(env.THINGS_RELAY_REDIRECT_URIS),
    trustProxy: parseTrustProxy(env.THINGS_RELAY_TRUST_PROXY),
    allowedClients: parseAllowedClients(env.THINGS_RELAY_ALLOWED_CLIENTS),
    serviceName: parseServiceName(env.THINGS_RELAY_SERVICE_NAME),
    consentPurpose: parseConsentPurpose(env.THINGS_RELAY_CONSENT_PURPOSE),
    scope: parseScope(env.THINGS_RELAY_SCOPE),
    ownerPassphraseHash,
    agentTokenHash,
    accessTokenTtlSec: 60 * 60,
    refreshTokenTtlSec: 30 * 24 * 60 * 60,
    requestTimeoutMs: 60_000,
    maxClients: 20,
  };
}
