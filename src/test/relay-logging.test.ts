import { describe, it } from "node:test";
import assert from "node:assert/strict";

import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

import { AGENT_OFFLINE, AGENT_TIMEOUT, errorResponse } from "../relay/hub.js";
import { forwardFailureLine, transportErrorLine } from "../relay/server.js";

const call: JSONRPCMessage = {
  jsonrpc: "2.0",
  id: 7,
  method: "tools/call",
  params: { name: "list_todos", arguments: { from: "inbox", secret: "my to-do title" } },
};

describe("relay log lines", () => {
  it("names the method and tool when the Mac is offline or slow, never the arguments", () => {
    const offline = forwardFailureLine(call, errorResponse(7, AGENT_OFFLINE, "Things host is not connected"));
    assert.equal(offline, "mcp tools/call (list_todos): Things host is not connected");
    const slow = forwardFailureLine(call, errorResponse(7, AGENT_TIMEOUT, "Things host did not answer in time"));
    assert.equal(slow, "mcp tools/call (list_todos): Things host did not answer in time");
    assert.ok(!(offline ?? "").includes("my to-do title"));
  });

  it("stays quiet for answers and for the Mac's own errors", () => {
    assert.equal(forwardFailureLine(call, { jsonrpc: "2.0", id: 7, result: { content: [] } }), undefined);
    assert.equal(forwardFailureLine(call, errorResponse(7, -32603, "osascript exited 1")), undefined);
    assert.equal(forwardFailureLine(call, undefined), undefined);
  });

  it("explains the protocol-version 400 as a fallback, and passes other errors through", () => {
    assert.equal(
      transportErrorLine("Bad Request: Unsupported protocol version: 2026-07-28 (supported versions: 2025-11-25)"),
      "mcp: client asked for protocol 2026-07-28, which this relay does not speak; answered 400 so it can fall back to an older one",
    );
    assert.equal(transportErrorLine("Parse error"), "mcp transport: Parse error");
  });
});
