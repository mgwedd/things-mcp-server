import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";

import { hashPassphrase, verifyPassphrase } from "../relay/crypto.js";
import { LOCKOUT_FAILURES, RelayOAuthProvider } from "../relay/oauth.js";
import { MemoryStateStore } from "../relay/store.js";

const CHEAP = { N: 1024, r: 8, p: 1 };
const PUBLIC = new URL("https://things.example.com");
const RESOURCE = new URL("https://things.example.com/mcp");
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

/** A stand-in for express's Response that records what authorize() sends. */
function fakeRes() {
  const out = { status: 0, body: "", headers: new Map<string, string>() };
  const res = {
    setHeader(k: string, v: string) {
      out.headers.set(k.toLowerCase(), v);
      return res;
    },
    status(n: number) {
      out.status = n;
      return res;
    },
    type() {
      return res;
    },
    send(b: string) {
      out.body = b;
      return res;
    },
  };
  return { res, out };
}

async function setup(opts: { now?: () => number; store?: MemoryStateStore } = {}) {
  const store = opts.store ?? new MemoryStateStore();
  const provider = new RelayOAuthProvider({
    publicUrl: PUBLIC,
    resourceUrl: RESOURCE,
    redirectUris: [CALLBACK],
    ownerPassphraseHash: await hashPassphrase("correct horse battery", CHEAP),
    accessTokenTtlSec: 3600,
    refreshTokenTtlSec: 30 * 86400,
    maxClients: 3,
    store,
    ...(opts.now ? { now: opts.now } : {}),
  });
  return { provider, store };
}

let clientCounter = 0;
async function register(provider: RelayOAuthProvider, redirect = CALLBACK): Promise<OAuthClientInformationFull> {
  const register = provider.clientsStore.registerClient;
  assert.ok(register);
  return register({
    client_id: `client-${++clientCounter}`,
    client_id_issued_at: clientCounter,
    client_name: "Claude",
    redirect_uris: [redirect],
    token_endpoint_auth_method: "none",
  } as unknown as OAuthClientInformationFull);
}

const VERIFIER = "v".repeat(64);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

async function getCode(provider: RelayOAuthProvider, client: OAuthClientInformationFull): Promise<string> {
  const { res, out } = fakeRes();
  await provider.authorize(
    client,
    { codeChallenge: CHALLENGE, redirectUri: CALLBACK, state: "st", resource: RESOURCE },
    res as never,
  );
  assert.equal(out.status, 200);
  assert.match(out.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  const pending = /name="pending" value="([^"]+)"/.exec(out.body)?.[1];
  assert.ok(pending);
  const outcome = await provider.completeConsent(pending, "correct horse battery", true);
  assert.equal(outcome.kind, "redirect");
  const location = new URL(outcome.kind === "redirect" ? outcome.location : "");
  assert.equal(location.searchParams.get("state"), "st");
  const code = location.searchParams.get("code");
  assert.ok(code);
  return code;
}

describe("relay crypto", () => {
  it("hashes and verifies a passphrase", async () => {
    const h = await hashPassphrase("a long passphrase", CHEAP);
    assert.match(h, /^scrypt\$1024\$8\$1\$/);
    assert.equal(await verifyPassphrase("a long passphrase", h), true);
    assert.equal(await verifyPassphrase("a long passphrasE", h), false);
  });
});

describe("relay OAuth provider", () => {
  it("refuses to register a redirect URI that is not on the allowlist", async () => {
    const { provider } = await setup();
    await assert.rejects(register(provider, "https://evil.example/callback"), /allowlist/);
  });

  it("runs the code flow and issues a token bound to the /mcp resource", async () => {
    const { provider } = await setup();
    const client = await register(provider);
    const code = await getCode(provider, client);
    assert.equal(await provider.challengeForAuthorizationCode(client, code), CHALLENGE);
    const tokens = await provider.exchangeAuthorizationCode(client, code, undefined, CALLBACK, RESOURCE);
    assert.equal(tokens.token_type, "Bearer");
    assert.ok(tokens.access_token.startsWith("tra_"));
    const info = await provider.verifyAccessToken(tokens.access_token);
    assert.equal(info.clientId, client.client_id);
    assert.deepEqual(info.scopes, ["things"]);
    assert.equal(info.resource?.href, RESOURCE.href);
  });

  it("rejects a resource other than this relay's MCP endpoint", async () => {
    const { provider } = await setup();
    const client = await register(provider);
    const { res } = fakeRes();
    await assert.rejects(
      provider.authorize(
        client,
        { codeChallenge: CHALLENGE, redirectUri: CALLBACK, resource: new URL("https://other.example/mcp") },
        res as never,
      ),
      /resource/,
    );
  });

  it("treats a reused code as theft and revokes what it issued", async () => {
    const { provider } = await setup();
    const client = await register(provider);
    const code = await getCode(provider, client);
    const tokens = await provider.exchangeAuthorizationCode(client, code);
    await assert.rejects(provider.challengeForAuthorizationCode(client, code), /already used/);
    await assert.rejects(provider.verifyAccessToken(tokens.access_token), /invalid or expired/);
    assert.ok(tokens.refresh_token);
    await assert.rejects(provider.exchangeRefreshToken(client, tokens.refresh_token), /already used|invalid/);
  });

  it("rotates refresh tokens and revokes the family on reuse", async () => {
    const { provider } = await setup();
    const client = await register(provider);
    const first = await provider.exchangeAuthorizationCode(client, await getCode(provider, client));
    assert.ok(first.refresh_token);
    const second = await provider.exchangeRefreshToken(client, first.refresh_token);
    assert.ok(second.refresh_token);
    assert.notEqual(second.refresh_token, first.refresh_token);
    await provider.verifyAccessToken(second.access_token);

    await assert.rejects(provider.exchangeRefreshToken(client, first.refresh_token), /already used/);
    await assert.rejects(provider.verifyAccessToken(second.access_token), /invalid or expired/);
    await assert.rejects(provider.exchangeRefreshToken(client, second.refresh_token), /already used/);
  });

  it("refuses a refresh token presented by another client", async () => {
    const { provider } = await setup();
    const a = await register(provider);
    const b = await register(provider);
    const tokens = await provider.exchangeAuthorizationCode(a, await getCode(provider, a));
    assert.ok(tokens.refresh_token);
    await assert.rejects(provider.exchangeRefreshToken(b, tokens.refresh_token), /another client/);
  });

  it("expires access tokens", async () => {
    let now = 1_000_000_000_000;
    const { provider } = await setup({ now: () => now });
    const client = await register(provider);
    const tokens = await provider.exchangeAuthorizationCode(client, await getCode(provider, client));
    now += 3601 * 1000;
    await assert.rejects(provider.verifyAccessToken(tokens.access_token), /invalid or expired/);
  });

  it("locks the consent form after repeated wrong passphrases", async () => {
    const { provider } = await setup();
    const client = await register(provider);
    const { res, out } = fakeRes();
    await provider.authorize(client, { codeChallenge: CHALLENGE, redirectUri: CALLBACK }, res as never);
    const pending = /name="pending" value="([^"]+)"/.exec(out.body)?.[1];
    assert.ok(pending);
    for (let i = 0; i < LOCKOUT_FAILURES; i++) {
      const o = await provider.completeConsent(pending, "wrong", true);
      assert.equal(o.kind === "page" ? o.status : 0, 401);
    }
    assert.equal(provider.isLockedOut(), true);
    const locked = await provider.completeConsent(pending, "correct horse battery", true);
    assert.equal(locked.kind === "page" ? locked.status : 0, 429);
  });

  it("redirects with access_denied when the owner denies", async () => {
    const { provider } = await setup();
    const client = await register(provider);
    const { res, out } = fakeRes();
    await provider.authorize(client, { codeChallenge: CHALLENGE, redirectUri: CALLBACK, state: "s1" }, res as never);
    const pending = /name="pending" value="([^"]+)"/.exec(out.body)?.[1];
    assert.ok(pending);
    const o = await provider.completeConsent(pending, "", false);
    assert.equal(o.kind, "redirect");
    const loc = new URL(o.kind === "redirect" ? o.location : "");
    assert.equal(loc.searchParams.get("error"), "access_denied");
    assert.equal(loc.searchParams.get("state"), "s1");
  });

  it("escapes a hostile client name on the consent page", async () => {
    const { provider } = await setup();
    const register = provider.clientsStore.registerClient;
    assert.ok(register);
    const client = await register({
      client_id: "hostile",
      client_name: "<script>alert(1)</script>",
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
    } as unknown as OAuthClientInformationFull);
    const { res, out } = fakeRes();
    await provider.authorize(client, { codeChallenge: CHALLENGE, redirectUri: CALLBACK }, res as never);
    assert.ok(!out.body.includes("<script>"));
    assert.ok(out.body.includes("&lt;script&gt;"));
  });

  it("keeps clients and refresh tokens across a restart, but not access tokens", async () => {
    const store = new MemoryStateStore();
    const { provider } = await setup({ store });
    const client = await register(provider);
    const tokens = await provider.exchangeAuthorizationCode(client, await getCode(provider, client));
    assert.ok(tokens.refresh_token);

    const { provider: restarted } = await setup({ store });
    await assert.rejects(restarted.verifyAccessToken(tokens.access_token), /invalid or expired/);
    const fresh = await restarted.exchangeRefreshToken(client, tokens.refresh_token);
    await restarted.verifyAccessToken(fresh.access_token);
  });

  it("evicts the oldest idle client when full, and never one holding a grant", async () => {
    const { provider } = await setup();
    const a = await register(provider);
    const b = await register(provider);
    const c = await register(provider);
    // a holds a live grant, so b (the oldest idle client) makes room.
    await provider.exchangeAuthorizationCode(a, await getCode(provider, a));
    await register(provider);
    assert.ok(await provider.clientsStore.getClient(a.client_id));
    assert.equal(await provider.clientsStore.getClient(b.client_id), undefined);
    assert.ok(await provider.clientsStore.getClient(c.client_id));
  });
});
