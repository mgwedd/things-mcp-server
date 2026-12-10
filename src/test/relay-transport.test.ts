import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { parseListen, parsePublicUrl, parseRedirectUris } from "../relay/config.js";
import { validateRelayUrl } from "../relay-transport.js";

describe("relay URL validation on the Mac", () => {
  it("accepts https anywhere", () => {
    assert.equal(validateRelayUrl("https://relay.example.com/").host, "relay.example.com");
  });

  it("accepts http only to loopback or a tailnet address", () => {
    validateRelayUrl("http://127.0.0.1:8788");
    validateRelayUrl("http://100.101.102.103:8788");
    validateRelayUrl("http://[fd7a:115c:a1e0::1]:8788");
    assert.throws(() => validateRelayUrl("http://relay.example.com:8788"), /https/);
    assert.throws(() => validateRelayUrl("http://100.128.0.1:8788"), /https/);
    assert.throws(() => validateRelayUrl("http://192.168.1.10:8788"), /https/);
  });

  it("refuses credentials, queries and fragments in the URL", () => {
    assert.throws(() => validateRelayUrl("https://user:pw@relay.example.com"), /credentials/);
    assert.throws(() => validateRelayUrl("https://relay.example.com/?token=x"), /query/);
  });
});

describe("relay config", () => {
  it("refuses wildcard binds and hostnames", () => {
    assert.throws(() => parseListen("0.0.0.0:8787", "x"), /every interface/);
    assert.throws(() => parseListen("[::]:8787", "x"), /every interface/);
    assert.throws(() => parseListen("example.com:8787", "x"), /IP address/);
    assert.deepEqual(parseListen("127.0.0.1:8787", "x"), { host: "127.0.0.1", port: 8787 });
    assert.deepEqual(parseListen("[::1]:8787", "x"), { host: "::1", port: 8787 });
  });

  it("requires an https public origin with no path", () => {
    assert.equal(parsePublicUrl("https://things.example.com").origin, "https://things.example.com");
    assert.throws(() => parsePublicUrl("http://things.example.com"), /https/);
    assert.throws(() => parsePublicUrl("https://things.example.com/mcp"), /bare origin/);
  });

  it("defaults the redirect allowlist to Claude's callbacks and refuses non-https", () => {
    assert.deepEqual(parseRedirectUris(undefined), [
      "https://claude.ai/api/mcp/auth_callback",
      "https://claude.com/api/mcp/auth_callback",
    ]);
    assert.throws(() => parseRedirectUris("http://evil.example/cb"), /https/);
  });
});
