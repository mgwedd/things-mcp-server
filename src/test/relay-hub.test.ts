import { describe, it } from "node:test";
import assert from "node:assert/strict";

import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

import { AGENT_OFFLINE, AGENT_TIMEOUT, AgentHub, RELAY_BUSY } from "../relay/hub.js";

function request(id: number | string, method = "tools/list"): JSONRPCMessage {
  return { jsonrpc: "2.0", id, method, params: {} };
}

function errorCode(m: JSONRPCMessage | undefined): number | undefined {
  return m && "error" in m ? m.error.code : undefined;
}

describe("relay AgentHub", () => {
  it("answers at once with an error when the Mac is not connected", async () => {
    const hub = new AgentHub({ requestTimeoutMs: 1000 });
    const reply = await hub.forward(request(1));
    assert.equal(errorCode(reply), AGENT_OFFLINE);
    assert.equal(reply && "id" in reply ? reply.id : undefined, 1);
  });

  it("rewrites ids so two callers using the same id do not collide", async () => {
    const hub = new AgentHub({ requestTimeoutMs: 5000 });
    const poll = hub.poll(1000);
    const a = hub.forward(request(1, "a"));
    const b = hub.forward(request(1, "b"));

    const first = await poll;
    const rest = await hub.poll(0);
    const delivered = [...first, ...rest];
    assert.equal(delivered.length, 2);
    const ids = delivered.map((m) => ("id" in m ? m.id : undefined));
    assert.notEqual(ids[0], ids[1]);
    assert.ok(ids.every((id) => typeof id === "string" && id.startsWith("r")));

    // Answer b first, then a; each caller gets its own result with its own id.
    const byMethod = new Map(delivered.map((m) => ["method" in m ? m.method : "", m]));
    const mb = byMethod.get("b");
    const ma = byMethod.get("a");
    assert.ok(mb && "id" in mb && ma && "id" in ma);
    hub.deliver([{ jsonrpc: "2.0", id: mb.id, result: { which: "b" } }]);
    hub.deliver([{ jsonrpc: "2.0", id: ma.id, result: { which: "a" } }]);

    const [ra, rb] = await Promise.all([a, b]);
    assert.deepEqual(ra, { jsonrpc: "2.0", id: 1, result: { which: "a" } });
    assert.deepEqual(rb, { jsonrpc: "2.0", id: 1, result: { which: "b" } });
  });

  it("times out a request the Mac never answers and drops it from the queue", async () => {
    const hub = new AgentHub({ requestTimeoutMs: 30 });
    await hub.poll(0); // marks the Mac as recently seen
    const reply = await hub.forward(request(7));
    assert.equal(errorCode(reply), AGENT_TIMEOUT);
    assert.deepEqual(await hub.poll(0), []);
  });

  it("ignores responses with unknown ids", () => {
    const hub = new AgentHub({ requestTimeoutMs: 1000 });
    assert.equal(hub.deliver([{ jsonrpc: "2.0", id: "r999", result: {} }, "junk", null]), 0);
  });

  it("refuses new requests when the queue is full", async () => {
    const hub = new AgentHub({ requestTimeoutMs: 5000, queueLimit: 2 });
    await hub.poll(0);
    void hub.forward(request(1));
    void hub.forward(request(2));
    assert.equal(errorCode(await hub.forward(request(3))), RELAY_BUSY);
    hub.close();
  });

  it("forwards notifications but never returns a reply for them", async () => {
    const hub = new AgentHub({ requestTimeoutMs: 1000 });
    const poll = hub.poll(1000);
    const reply = await hub.forward({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(reply, undefined);
    assert.deepEqual(await poll, [{ jsonrpc: "2.0", method: "notifications/initialized" }]);
  });

  it("requeues messages a closed poll could not take", async () => {
    const hub = new AgentHub({ requestTimeoutMs: 5000 });
    const first = hub.poll(1000);
    const pending = hub.forward(request(1));
    const taken = await first;
    hub.requeue(taken);
    const again = await hub.poll(0);
    assert.equal(again.length, 1);
    const m = again[0];
    assert.ok(m && "id" in m);
    hub.deliver([{ jsonrpc: "2.0", id: m.id, result: {} }]);
    assert.deepEqual(await pending, { jsonrpc: "2.0", id: 1, result: {} });
  });

  it("counts the Mac as gone soon after its poll connection drops", async () => {
    let now = 1_000_000;
    const hub = new AgentHub({ requestTimeoutMs: 5000, onlineGraceMs: 10_000, now: () => now });
    const abort = new AbortController();
    const poll = hub.poll(25_000, abort.signal);
    assert.equal(hub.isOnline(), true);
    now += 20_000;
    abort.abort();
    assert.deepEqual(await poll, []);
    // The poll started 20 s ago and the drop is not a sign of life.
    assert.equal(hub.isOnline(), false);
    assert.equal(errorCode(await hub.forward(request(1))), AGENT_OFFLINE);
  });

  it("stays connected between one poll ending and the next", async () => {
    let now = 1_000_000;
    const hub = new AgentHub({ requestTimeoutMs: 5000, onlineGraceMs: 10_000, now: () => now });
    await hub.poll(0);
    now += 5_000;
    assert.equal(hub.isOnline(), true);
    now += 6_000;
    assert.equal(hub.isOnline(), false);
  });

  it("fails outstanding requests on close", async () => {
    const hub = new AgentHub({ requestTimeoutMs: 5000 });
    await hub.poll(0);
    const pending = hub.forward(request(1));
    hub.close();
    assert.equal(errorCode(await pending), AGENT_OFFLINE);
  });
});
