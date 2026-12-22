import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

import { describeFetchError, RelayClientTransport, validateRelayUrl } from "../relay-transport.js";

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

describe("relay connection logging on the Mac", () => {
  it("names the network cause of a failed fetch", () => {
    const err = new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:23917"), { code: "ECONNREFUSED" }) });
    assert.equal(describeFetchError(err), "ECONNREFUSED");
    assert.equal(describeFetchError(new Error("poll returned HTTP 401 (agent token rejected)")), "poll returned HTTP 401 (agent token rejected)");
    assert.equal(describeFetchError("nope"), "unknown error");
  });

  it("says why it cannot connect, once per reason, then that it connected", async () => {
    const lines: string[] = [];
    let calls = 0;
    const refused = () => new TypeError("fetch failed", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) });
    let release: () => void = () => undefined;
    const done = new Promise<void>((r) => (release = r));
    const fetchImpl = (async () => {
      calls++;
      if (calls <= 3) throw refused();
      if (calls === 4) return new Response(null, { status: 401 });
      release();
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const t = new RelayClientTransport({
      baseUrl: new URL("http://127.0.0.1:1"),
      token: "secret-agent-token",
      maxBackoffMs: 2,
      unauthorizedRetryMs: 2,
      fetchImpl,
      log: (l) => lines.push(l),
    });
    await t.start();
    await done;
    await t.close();
    assert.deepEqual(lines, [
      "cannot reach the relay (ECONNREFUSED); retrying",
      "ERROR: the relay rejected the agent token (HTTP 401). Remote access is down until the relay has this Mac's token hash; trying again in 0 s",
      "connected",
    ]);
    assert.ok(lines.every((l) => !l.includes("secret-agent-token")));
  });
});

/**
 * A minimal gateway speaking the agent protocol over real HTTP: a long poll
 * that returns queued messages (200) or nothing (204), and a deliver endpoint.
 */
async function fakeGateway(token: string) {
  const queue: JSONRPCMessage[] = [];
  const replies: JSONRPCMessage[] = [];
  let held: ServerResponse | undefined;
  let onReply: () => void = () => undefined;
  let onPoll: () => void = () => undefined;
  let polls = 0;

  const flush = () => {
    if (!held || queue.length === 0) return;
    held.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(queue.splice(0)));
    held = undefined;
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/agent/poll?wait=")) {
      polls++;
      held = res;
      res.on("close", () => {
        if (held === res) held = undefined;
      });
      flush();
      onPoll();
      return;
    }
    if (req.method === "POST" && req.url === "/agent/deliver") {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (c: string) => (body += c));
      req.on("end", () => {
        replies.push(...(JSON.parse(body) as JSONRPCMessage[]));
        res.writeHead(204).end();
        onReply();
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));

  const waitFor = async (done: () => boolean, hook: (wake: () => void) => void) => {
    while (!done()) await new Promise<void>((r) => hook(r));
  };
  return {
    url: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    polls: () => polls,
    polled: (n: number) => waitFor(() => polls >= n && held !== undefined, (w) => (onPoll = w)),
    async ask(message: JSONRPCMessage): Promise<JSONRPCMessage> {
      const n = replies.length;
      queue.push(message);
      flush();
      await waitFor(() => replies.length > n, (w) => (onReply = w));
      return replies[n]!;
    },
    /** Ends the held poll with no work, as at the end of the wait. */
    empty() {
      held?.writeHead(204).end();
      held = undefined;
    },
    /** Cuts the connection, as a restarting gateway would. */
    drop() {
      held?.destroy();
      held = undefined;
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

describe("the agent protocol against a gateway", { timeout: 10_000 }, () => {
  async function connected(token = "agent-token") {
    const gateway = await fakeGateway("agent-token");
    const lines: string[] = [];
    const transport = new RelayClientTransport({
      baseUrl: gateway.url,
      token,
      maxBackoffMs: 5,
      log: (l) => lines.push(l),
    });
    const server = new Server({ name: "agent", version: "0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(CallToolRequestSchema, async (req) => ({
      content: [{ type: "text", text: `echo:${String(req.params.arguments?.text)}` }],
    }));
    await server.connect(transport);
    return { gateway, server, lines };
  }

  const call = (id: number): JSONRPCMessage => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "echo", arguments: { text: `n${id}` } },
  });
  const echo = (id: number) => ({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `echo:n${id}` }] } });

  it("polls with its token, answers what it is given, and polls again after an empty wait", async () => {
    const { gateway, server } = await connected();
    assert.deepEqual(await gateway.ask(call(1)), echo(1));
    await gateway.polled(2);
    gateway.empty();
    await gateway.polled(3);
    assert.deepEqual(await gateway.ask(call(2)), echo(2));
    await server.close();
    gateway.close();
  });

  it("reconnects after the gateway drops the poll", async () => {
    const { gateway, server, lines } = await connected();
    await gateway.polled(1);
    gateway.empty();
    await gateway.polled(2);
    gateway.drop();
    await gateway.polled(3);
    assert.deepEqual(await gateway.ask(call(1)), echo(1));
    assert.match(lines.join("\n"), /disconnected \(.+\); retrying/);
    await server.close();
    gateway.close();
  });

  it("cancels the poll it is holding when closed", { timeout: 2_000 }, async () => {
    const { gateway, server } = await connected();
    await gateway.polled(1);
    await server.close();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(gateway.polls(), 1);
    gateway.close();
  });

  it("is turned away with the wrong token", async () => {
    const { gateway, server, lines } = await connected("wrong");
    while (lines.length === 0) await new Promise((r) => setTimeout(r, 5));
    assert.match(lines[0]!, /rejected the agent token \(HTTP 401\)/);
    assert.equal(gateway.polls(), 0);
    await server.close();
    gateway.close();
  });
});
