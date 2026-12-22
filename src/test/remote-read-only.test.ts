// Clients that come through the relay are read-only (D-022). The server runs
// behind the real RelayClientTransport with a fake relay; `osascript`, `open`,
// the Keychain, the audit log and the owner override are all replaced.
import { after, afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

import { setScriptExecForTests } from "../applescript.js";
import type { AuditRecord } from "../audit.js";
import { cacheSecretForTests, clearSecretCache, KNOWN_ACCOUNTS } from "../keychain.js";
import { getToolPolicy, setUserPolicyPathForTests } from "../policy.js";
import { RelayClientTransport } from "../relay-transport.js";
import { createServerFor } from "../server.js";
import { setOpenerForTests } from "../things-url.js";
import type { RunDeps } from "../tools/index.js";

const READ_TOOLS = [
  "find_todos",
  "get_project",
  "get_todo",
  "list_areas",
  "list_by_deadline_window",
  "list_tags",
  "list_todos",
  "snapshot",
];

/** One call per write tier and per navigate tool, each with valid arguments. */
const REFUSED: [string, Record<string, unknown>][] = [
  ["add_todo", { title: "Milk" }],
  ["complete_todo", { id: "t1" }],
  ["delete_todos", { ids: ["t1"] }],
  ["show", { id: "today" }],
  ["search", { query: "x" }],
];

const dir = mkdtempSync(join(tmpdir(), "things-remote-"));
const override = join(dir, "policy.yaml");

/** Everything that reached Things, or asked the owner. */
const touched: string[] = [];
const audit: AuditRecord[] = [];
const deps: RunDeps = {
  log: (record) => audit.push(record),
  confirm: async ({ tool }) => {
    touched.push(`dialog ${tool}`);
    return true;
  },
};

beforeEach(() => {
  touched.length = 0;
  audit.length = 0;
  rmSync(override, { force: true });
  setUserPolicyPathForTests(override);
  setScriptExecForTests(async (script) => {
    touched.push(`script ${script.slice(0, 40)}`);
    return "";
  });
  setOpenerForTests(async (args) => {
    touched.push(`open ${args.at(-1)}`);
  });
  cacheSecretForTests(KNOWN_ACCOUNTS.token, "test-token");
});

afterEach(() => {
  setScriptExecForTests(undefined);
  setOpenerForTests(undefined);
  setUserPolicyPathForTests();
  clearSecretCache();
});

after(() => rmSync(dir, { recursive: true, force: true }));

function ownerPolicy(yaml: string): void {
  writeFileSync(override, yaml);
  setUserPolicyPathForTests(override);
}

async function localClient(): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "local", version: "0" });
  await Promise.all([createServerFor(serverSide, deps).connect(serverSide), client.connect(clientSide)]);
  return client;
}

/** A remote client: the fake relay hands its messages to the Mac's long poll. */
async function remoteClient(): Promise<Client> {
  const inbox: JSONRPCMessage[] = [];
  let wake: () => void = () => undefined;
  const [clientSide, relaySide] = InMemoryTransport.createLinkedPair();
  relaySide.onmessage = (message) => {
    inbox.push(message);
    wake();
  };
  const transport = new RelayClientTransport({
    baseUrl: new URL("http://127.0.0.1:1"),
    token: "t",
    log: () => undefined,
    fetchImpl: (async (url: URL, init: RequestInit) => {
      if (url.pathname.endsWith("/agent/deliver")) {
        for (const message of JSON.parse(String(init.body)) as JSONRPCMessage[]) await relaySide.send(message);
        return new Response(null, { status: 204 });
      }
      if (inbox.length === 0) {
        await new Promise<void>((resolve, reject) => {
          wake = resolve;
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
        });
      }
      return Response.json(inbox.splice(0));
    }) as typeof fetch,
  });
  const server = createServerFor(transport, deps);
  await server.connect(transport);
  const client = new Client({ name: "remote", version: "0" });
  await client.connect(clientSide);
  const close = client.close.bind(client);
  client.close = async () => {
    await close();
    await server.close();
  };
  return client;
}

const names = async (client: Client) => (await client.listTools()).tools.map((t) => t.name).sort();

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const [first] = result.content as { text: string }[];
  return { isError: result.isError === true, text: first!.text };
}

describe("remote clients over the relay", () => {
  it("are offered the read tools and nothing else", async () => {
    const client = await remoteClient();
    assert.deepEqual(await names(client), READ_TOOLS);
    await client.close();
  });

  it("are refused a write or a window before anything runs", async () => {
    const client = await remoteClient();
    for (const [name, args] of REFUSED) {
      const result = await call(client, name, args);
      assert.equal(result.isError, true, name);
      assert.match(result.text, /changes from remote clients go through eido proposals/, name);
    }
    assert.deepEqual(touched, []);
    assert.deepEqual(
      audit.map((r) => [r.tool, r.outcome]),
      REFUSED.map(([name]) => [name, "denied"]),
    );
    await client.close();
  });

  it("can still read", async () => {
    const client = await remoteClient();
    const result = await call(client, "list_tags", {});
    assert.equal(result.isError, false, result.text);
    assert.equal(touched.length, 1);
    await client.close();
  });

  it("get the one tool the owner's remote.tools re-allows", async () => {
    ownerPolicy("remote:\n  tools:\n    add_todo:\n      decision: dry-run\n");
    const client = await remoteClient();
    assert.deepEqual(await names(client), ["add_todo", ...READ_TOOLS]);
    const added = await call(client, "add_todo", { title: "Milk" });
    assert.equal(added.isError, false, added.text);
    const other = await call(client, "complete_todo", { id: "t1" });
    assert.equal(other.isError, true);
    await client.close();
  });

  it("keep the normal rate limit on a re-allowed tool", () => {
    ownerPolicy("remote:\n  tools:\n    add_todo:\n      decision: allow\n");
    assert.deepEqual(getToolPolicy("add_todo", true), {
      decision: "allow",
      rateLimit: { count: 100, perSeconds: 3600 },
    });
  });

  it("do not get a read tool the owner turned off for everyone", async () => {
    ownerPolicy("tools:\n  list_tags:\n    decision: deny\n");
    const client = await remoteClient();
    assert.deepEqual(await names(client), READ_TOOLS.filter((n) => n !== "list_tags"));
    const result = await call(client, "list_tags", {});
    assert.equal(result.isError, true);
    assert.doesNotMatch(result.text, /eido/);
    assert.deepEqual(touched, []);
    await client.close();
  });

  it("stay under the normal policy when remote.default is loosened", () => {
    ownerPolicy("remote:\n  default:\n    decision: allow\n");
    assert.equal(getToolPolicy("add_todo", true).decision, "allow");
    assert.equal(getToolPolicy("delete_todos", true).decision, "confirm");
    assert.equal(getToolPolicy("empty_trash", true).decision, "deny");
  });
});

describe("local stdio clients", () => {
  it("are still offered every tool and can write", async () => {
    const client = await localClient();
    const offered = await names(client);
    for (const [name] of REFUSED) assert.ok(offered.includes(name), name);
    const result = await call(client, "show", { id: "today" });
    assert.equal(result.isError, false, result.text);
    assert.equal(touched.length, 1);
    assert.match(touched[0]!, /^open things:\/\/\/show/);
    await client.close();
  });
});
