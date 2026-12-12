import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { renderConsentPage } from "../relay/consent.js";
import { parseConsentPurpose, parseServiceName } from "../relay/config.js";
import { AGENT_OFFLINE, AGENT_TIMEOUT, AgentHub } from "../relay/hub.js";

// A second relay on the same Mac (for another app) runs this same code. Its
// consent page and errors must name that app, so a grant for one is never
// mistaken for a grant for the other.

const view = { pendingId: "p", clientName: "Claude", redirectUri: "https://claude.ai/api/mcp/auth_callback" };

describe("relay service name", () => {
  it("names Things by default", () => {
    const html = renderConsentPage(view);
    assert.match(html, /<title>Allow access to Things<\/title>/);
    assert.match(html, /<h1>Allow access to Things\?<\/h1>/);
    assert.match(html, /wants to read and change your Things to-dos through this relay\./);
    assert.equal(parseServiceName(undefined), "Things");
    assert.equal(parseConsentPurpose(" "), "read and change your Things to-dos");
  });

  it("names the configured service and purpose instead", () => {
    const html = renderConsentPage({
      ...view,
      serviceName: parseServiceName("eido"),
      purpose: parseConsentPurpose("read eido's status and propose actions you approve on your phone"),
    });
    assert.match(html, /<title>Allow access to eido<\/title>/);
    assert.match(html, /<h1>Allow access to eido\?<\/h1>/);
    assert.match(html, /wants to read eido&#39;s status and propose actions you approve on your phone through this relay\./);
    assert.doesNotMatch(html, /Things/);
  });

  it("refuses markup, control characters and overlong values", () => {
    assert.throws(() => parseServiceName("<script>"), /THINGS_RELAY_SERVICE_NAME may use/);
    assert.throws(() => parseServiceName("a\u0000b"), /THINGS_RELAY_SERVICE_NAME may use/);
    assert.throws(() => parseServiceName("x".repeat(41)), /at most 40/);
    assert.throws(() => parseConsentPurpose("see https://evil.example"), /THINGS_RELAY_CONSENT_PURPOSE may use/);
    assert.throws(() => parseConsentPurpose("y".repeat(121)), /at most 120/);
  });

  it("names the service in the hub's errors", async () => {
    const offline = new AgentHub({ requestTimeoutMs: 50, serviceName: "eido" });
    const reply = await offline.forward({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.deepEqual(reply, { jsonrpc: "2.0", id: 1, error: { code: AGENT_OFFLINE, message: "eido host is not connected" } });

    const silent = new AgentHub({ requestTimeoutMs: 20, serviceName: "eido" });
    void silent.poll(1000);
    const late = await silent.forward({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.deepEqual(late, { jsonrpc: "2.0", id: 2, error: { code: AGENT_TIMEOUT, message: "eido host did not answer in time" } });
    silent.close();
  });
});
