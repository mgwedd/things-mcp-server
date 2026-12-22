// The guarantees an unattended client relies on (D-021). `osascript`, `open`
// and the Keychain are replaced by fakes; nothing here talks to Things.
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { AS_HELPERS, ROW_SEP, TSV_SEP, searchTodosScript, setScriptExecForTests, todoListScript } from "../applescript.js";
import { type AuditRecord } from "../audit.js";
import { cacheSecretForTests, clearSecretCache, KNOWN_ACCOUNTS } from "../keychain.js";
import { MAX_DELIVER_BYTES, RelayClientTransport } from "../relay-transport.js";
import { createServer } from "../server.js";
import { clearSnapshotCache, snapshot } from "../snapshot.js";
import { openUrl, setOpenerForTests } from "../things-url.js";
import { runWithPolicy, TOOLS, toolAdvertisement, type ToolDef } from "../tools/index.js";
import { createWait } from "../tools/verify.js";

const scripts: string[] = [];
const opened: string[][] = [];
/** Items the fake Things has. */
let things: { id: string; kind: "to do" | "project"; name: string }[] = [];
let onOpen: (url: string) => void = () => undefined;

const quoted = (s: string) => [...s.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!);

function fakeThings(script: string): string {
  const refs = /repeat with idRef in \{(.*)\}/.exec(script);
  if (refs) {
    return quoted(refs[1]!)
      .map((id) => {
        const item = things.find((t) => t.id === id);
        return [id, item?.kind ?? "missing", item?.name ?? ""].join(TSV_SEP);
      })
      .join(ROW_SEP);
  }
  const titles = /repeat with titleRef in \{(.*)\}/.exec(script);
  if (titles) {
    const kind = /every (to do|project) whose/.exec(script)![1];
    return quoted(titles[1]!)
      .map((title) => ["ids", ...things.filter((t) => t.kind === kind && t.name === title).map((t) => t.id)].join(TSV_SEP))
      .join(ROW_SEP);
  }
  return "";
}

const saved = { ...createWait };

beforeEach(() => {
  scripts.length = 0;
  opened.length = 0;
  things = [];
  onOpen = () => undefined;
  setScriptExecForTests(async (s) => {
    scripts.push(s);
    return fakeThings(s);
  });
  setOpenerForTests(async (args) => {
    opened.push(args);
    onOpen(args.at(-1)!);
  });
  cacheSecretForTests(KNOWN_ACCOUNTS.token, "test-token");
  Object.assign(createWait, { intervalMs: 1, timeoutMs: 30 });
  clearSnapshotCache();
});

afterEach(() => {
  setScriptExecForTests(undefined);
  setOpenerForTests(undefined);
  clearSecretCache();
  Object.assign(createWait, saved);
});

const tool = (name: string) => TOOLS.find((t) => t.name === name)!;

async function call(name: string | ToolDef, args: unknown, budgetMs?: number) {
  const logs: AuditRecord[] = [];
  const res = await runWithPolicy(typeof name === "string" ? tool(name) : name, { decision: "allow" }, args, {
    log: (r) => logs.push(r),
    confirm: async () => true,
    ...(budgetMs === undefined ? {} : { budgetMs }),
  });
  return { ...res, data: res.data as Record<string, unknown> | undefined, logs };
}

describe("writes by id check the item first", () => {
  const cases: [string, Record<string, unknown>][] = [
    ["update_todo", { id: "gone", title: "x" }],
    ["complete_todo", { id: "gone" }],
    ["cancel_todo", { id: "gone" }],
    ["reschedule", { id: "gone", when: "today" }],
    ["update_project", { id: "gone", title: "x" }],
    ["complete_project", { id: "gone" }],
    ["cancel_project", { id: "gone" }],
    ["clone_project", { id: "gone", title: "Copy" }],
  ];
  for (const [name, args] of cases) {
    it(`${name} fails on an unknown id and sends nothing`, async () => {
      const res = await call(name, args);
      assert.equal(res.ok, false);
      assert.match(res.error!, /not found: id gone\. Nothing was changed/);
      assert.deepEqual(opened, []);
    });
  }

  it("refuses a project id where a to-do is wanted", async () => {
    things = [{ id: "p1", kind: "project", name: "Plan" }];
    const res = await call("complete_todo", { id: "p1" });
    assert.match(res.error!, /is a project, not a to-do/);
    assert.deepEqual(opened, []);
  });

  it("sends an update for an item that exists", async () => {
    things = [{ id: "t1", kind: "to do", name: "Call" }];
    const res = await call("complete_todo", { id: "t1" });
    assert.equal(res.ok, true);
    assert.equal(opened.length, 1);
  });

  it("sends no bulk update when one item is missing", async () => {
    things = [{ id: "t1", kind: "to do", name: "Call" }];
    const item = (id: string) => ({ type: "to-do", operation: "update", id, attributes: { title: "n" } });
    const res = await call("bulk_reorganize", { data: [item("t1"), item("gone")] });
    assert.match(res.error!, /not found: id gone/);
    assert.deepEqual(opened, []);
  });
});

describe("creates return the new id", () => {
  it("returns the id that appeared, not an older item with the same title", async () => {
    things = [{ id: "old", kind: "to do", name: "Buy milk" }];
    onOpen = () => things.push({ id: "new", kind: "to do", name: "Buy milk" });
    const res = await call("add_todo", { title: "Buy milk" });
    assert.equal(res.data!.id, "new");
    assert.deepEqual(res.data!.ids, ["new"]);
  });

  it("returns a new project's id", async () => {
    onOpen = () => things.push({ id: "p9", kind: "project", name: "Move" });
    const res = await call("add_project", { title: "Move" });
    assert.equal(res.data!.id, "p9");
  });

  it("says the outcome is unknown when the item never appears", async () => {
    const res = await call("add_todo", { title: "Buy milk" });
    assert.equal(res.ok, false);
    assert.match(res.error!, /^Outcome unknown: .*Read or search Things before retrying/);
    assert.equal(res.logs[0]?.outcome, "error");
  });
});

describe("one time budget per call", () => {
  const slow = (tier: ToolDef["tier"], handler: () => Promise<unknown>): ToolDef => ({
    name: `_slow_${Math.random()}`,
    tier,
    description: "",
    inputSchema: z.object({}),
    requiresToken: false,
    handler,
  });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("reports an unknown outcome when a write overruns", async () => {
    const res = await call(slow("reorganize", async () => {
      await openUrl("things:///x");
      await sleep(200);
    }), {}, 30);
    assert.equal(res.ok, false);
    assert.match(res.error!, /^Outcome unknown: .*did not finish within.*before retrying/);
  });

  it("does not start a write once the budget is spent", async () => {
    const res = await call(slow("reorganize", async () => {
      await sleep(60);
      await openUrl("things:///late");
    }), {}, 20);
    assert.match(res.error!, /nothing was changed/);
    await sleep(80);
    assert.deepEqual(opened, []);
  });

  it("counts the owner dialog against the same budget", async () => {
    let ran = false;
    const logs: AuditRecord[] = [];
    const res = await runWithPolicy(
      slow("destructive", async () => {
        ran = true;
      }),
      { decision: "confirm" },
      {},
      { log: (r) => logs.push(r), confirm: () => sleep(200).then(() => true), budgetMs: 20 },
    );
    assert.equal(res.ok, false);
    assert.equal(ran, false);
    assert.equal(logs[0]?.outcome, "denied");
  });
});

describe("find_todos", () => {
  it("searches the name and notes of every open list", () => {
    const script = searchTodosScript("tax", 50);
    assert.match(script, /\{"Inbox", "Today", "Upcoming", "Anytime", "Someday"\}/);
    assert.match(script, /\(name of t\) contains q\) or \(\(notes of t\) contains q/);
    assert.match(tool("find_todos").description, /Someday/);
  });
});

describe("tool annotations", () => {
  const hints = (name: string) => toolAdvertisement(tool(name), "allow").annotations!;

  it("marks tools that overwrite or end data as destructive", () => {
    for (const name of ["update_todo", "update_project", "update_area", "update_tag", "bulk_reorganize", "complete_project", "cancel_todo", "cancel_project"]) {
      assert.equal(hints(name).destructiveHint, true, name);
    }
    for (const name of ["add_todo", "complete_todo", "reschedule", "list_todos", "show"]) {
      assert.equal(hints(name).destructiveHint, false, name);
    }
  });

  it("does not call show and search read-only", () => {
    assert.equal(hints("show").readOnlyHint, false);
    assert.equal(hints("search").readOnlyHint, false);
    assert.equal(hints("get_todo").readOnlyHint, true);
  });

  it("marks only repeatable calls as idempotent", () => {
    assert.equal(hints("complete_todo").idempotentHint, true);
    assert.equal(hints("update_todo").idempotentHint, false);
    assert.equal(hints("add_todo").idempotentHint, false);
  });
});

describe("input validation", () => {
  const update = { type: "to-do", operation: "update", id: "t1", attributes: { title: "n" } };
  const bad: [string, unknown][] = [
    ["a create", { ...update, operation: "create" }],
    ["an unknown attribute", { ...update, attributes: { bogus: 1 } }],
    ["an unknown field", { ...update, extra: true }],
    ["a missing id", { type: "to-do", operation: "update", attributes: {} }],
    ["a heading", { ...update, type: "heading" }],
  ];
  for (const [what, item] of bad) {
    it(`bulk_reorganize refuses ${what}`, () => {
      assert.equal(tool("bulk_reorganize").inputSchema.safeParse({ data: [item] }).success, false);
    });
  }

  it("bulk_reorganize takes 50 updates and no more", () => {
    const schema = tool("bulk_reorganize").inputSchema;
    assert.equal(schema.safeParse({ data: Array(50).fill(update) }).success, true);
    assert.equal(schema.safeParse({ data: Array(51).fill(update) }).success, false);
  });

  it("rejects unknown arguments instead of dropping them", async () => {
    for (const [name, args] of [
      ["list_areas", { verbose: true }],
      ["complete_todo", { id: "t1", when: "today" }],
      ["list_tags", { x: 1 }],
      ["snapshot", { fresh: true }],
    ] as const) {
      const res = await call(name, args);
      assert.match(res.error ?? "", /Invalid input/, name);
    }
  });

  it("refuses an add_todo with nothing to add", () => {
    assert.equal(tool("add_todo").inputSchema.safeParse({ notes: "x" }).success, false);
  });
});

describe("list_todos", () => {
  const row = (id: string, notes = "") => [id, "n", "open", notes, "", "", "", "", "", "", ""].join(TSV_SEP);
  const answer = (raw: string) =>
    setScriptExecForTests(async (s) => {
      scripts.push(s);
      return raw;
    });

  for (const [from, args] of [
    ["area", { id: "a" }],
    ["area", { name: "Home" }],
    ["tag", { name: "x" }],
    ["project", { id: "p" }],
    ["project", { name: "Plan" }],
  ] as const) {
    it(`fails for a ${from} that does not exist (${Object.keys(args)[0]})`, async () => {
      answer("␂MISSING␂");
      const res = await call("list_todos", { from, ...args });
      assert.equal(res.ok, false);
      assert.match(res.error!, new RegExp(`${from} not found`, "i"));
    });
  }

  it("asks Things for one window and says where the next starts", async () => {
    answer(["7", row("c"), row("d")].join(ROW_SEP));
    const res = await call("list_todos", { from: "logbook", limit: 2, offset: 2 });
    assert.match(scripts[0]!, /total is greater than or equal to 2 and total is less than 4/);
    assert.equal(res.data!.total, 7);
    assert.equal(res.data!.nextOffset, 4);
  });

  it("reads 100 by default", async () => {
    answer("0" + ROW_SEP);
    const res = await call("list_todos", { from: "anytime" });
    assert.match(scripts[0]!, /total is less than 100 then/);
    assert.equal(res.data!.nextOffset, undefined);
    assert.deepEqual(res.data!.items, []);
  });

  it("cuts a page of long notes short and says where to go on", async () => {
    const long = "x".repeat(400_000);
    answer(["3", row("a", long), row("b", long), row("c", long)].join(ROW_SEP));
    const res = await call("list_todos", { from: "inbox" });
    assert.equal(res.data!.count, 2);
    assert.equal(res.data!.nextOffset, 2);
  });
});

describe("free text in rows", () => {
  it("cannot shift the columns", { skip: process.platform !== "darwin" }, () => {
    // Pure string handlers: this runs osascript without addressing any app.
    const handlers = ["safeStr", "clean"].map((n) => new RegExp(`^on ${n}\\(v\\)[\\s\\S]*?^end ${n}$`, "m").exec(AS_HELPERS)![0]);
    const out = execFileSync("osascript", ["-"], {
      input: `${handlers.join("\n")}\nreturn my clean("a" & tab & "b␞c")`,
      encoding: "utf8",
    });
    assert.equal(out, "a b c\n");
    assert.match(todoListScript("Inbox"), /my clean\(notes of t\)/);
  });
});

describe("snapshot cache", () => {
  it("is dropped after a write", async () => {
    things = [{ id: "t1", kind: "to do", name: "Call" }];
    const reads = () => scripts.filter((s) => /every area|areas/.test(s)).length;
    await snapshot({ includeProjects: false });
    await snapshot({ includeProjects: false });
    const cached = reads();
    await call("complete_todo", { id: "t1" });
    await snapshot({ includeProjects: false });
    assert.equal(reads(), cached * 2);
  });
});

describe("opening Things", () => {
  it("stays in the background except for show and search", async () => {
    things = [{ id: "t1", kind: "to do", name: "Call" }];
    await call("complete_todo", { id: "t1" });
    await call("show", { id: "today" });
    await call("search", { query: "x" });
    assert.deepEqual(
      opened.map((args) => args[0] === "-g"),
      [true, false, false],
    );
  });
});

describe("server instructions", () => {
  it("tell the client how to write safely", async () => {
    const server = createServer();
    const client = new Client({ name: "t", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const text = client.getInstructions() ?? "";
    assert.match(text, /Read before writing/);
    assert.match(text, /never retry it without reading/);
    assert.match(text, /owner present at the Mac/);
    await client.close();
  });
});

describe("relay agent transport", () => {
  const options = { baseUrl: new URL("http://127.0.0.1:1"), token: "t" };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** A poll that stays open until the transport gives up on it. */
  const hang = (signal: AbortSignal) =>
    new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));

  it("waits no more than 5 s between reconnects", async () => {
    const delays: number[] = [];
    const real = globalThis.setTimeout;
    const random = Math.random;
    Math.random = () => 1;
    globalThis.setTimeout = ((fn: () => void, ms: number) => {
      delays.push(ms);
      return real(fn, 0);
    }) as typeof setTimeout;
    let calls = 0;
    let t: RelayClientTransport | undefined;
    try {
      await new Promise<void>((done) => {
        t = new RelayClientTransport({
          ...options,
          log: () => undefined,
          fetchImpl: (async (_url: unknown, init: RequestInit) => {
            if (++calls < 9) throw new Error("down");
            done();
            return hang(init.signal!);
          }) as typeof fetch,
        });
        void t.start();
      });
    } finally {
      globalThis.setTimeout = real;
      Math.random = random;
      await t?.close();
    }
    assert.equal(Math.max(...delays), 5000);
  });

  it("gives up on a poll that never answers", { timeout: 5_000 }, async () => {
    let calls = 0;
    let t: RelayClientTransport | undefined;
    await new Promise<void>((done) => {
      t = new RelayClientTransport({
        ...options,
        pollWaitSec: -10, // makes the poll's own limit (wait + 10 s) zero
        maxBackoffMs: 1,
        log: () => undefined,
        fetchImpl: (async (_url: unknown, init: RequestInit) => {
          if (++calls === 2) done();
          return hang(init.signal!);
        }) as typeof fetch,
      });
      void t.start();
      setTimeout(done, 1_000).unref();
    });
    await t!.close();
    assert.ok(calls >= 2, "the hung poll was never abandoned");
  });

  it("does not hammer a relay that rejects its token", async () => {
    let calls = 0;
    const lines: string[] = [];
    const t = new RelayClientTransport({
      ...options,
      maxBackoffMs: 1,
      log: (l) => lines.push(l),
      fetchImpl: (async () => {
        calls++;
        return new Response(null, { status: 401 });
      }) as typeof fetch,
    });
    await t.start();
    await sleep(50);
    await t.close();
    assert.equal(calls, 1);
    assert.match(lines[0]!, /^ERROR: .*rejected the agent token/);
  });

  it("logs a message it could not deliver", async () => {
    const lines: string[] = [];
    const t = new RelayClientTransport({
      ...options,
      log: (l) => lines.push(l),
      fetchImpl: (async () => new Response(null, { status: 413 })) as typeof fetch,
    });
    await assert.rejects(t.send({ jsonrpc: "2.0", id: 1, result: {} }));
    assert.match(lines[0]!, /could not deliver a message \(deliver returned HTTP 413\)/);
  });

  it("answers with a small error instead of a result over the relay's limit", async () => {
    const bodies: string[] = [];
    const t = new RelayClientTransport({
      ...options,
      log: () => undefined,
      fetchImpl: (async (_url: unknown, init: RequestInit) => {
        bodies.push(String(init.body));
        return new Response(null, { status: 204 });
      }) as typeof fetch,
    });
    await t.send({ jsonrpc: "2.0", id: 7, result: { text: "x".repeat(MAX_DELIVER_BYTES) } });
    const [sent] = JSON.parse(bodies[0]!) as (JSONRPCMessage & { error?: { message: string } })[];
    assert.ok(bodies[0]!.length < 1000);
    assert.equal((sent as { id: number }).id, 7);
    assert.match(sent!.error!.message, /too large/);
  });

  it("timestamps its log lines", async () => {
    const real = process.stderr.write;
    let written = "";
    process.stderr.write = ((chunk: unknown) => {
      written += String(chunk);
      return true;
    }) as typeof process.stderr.write;
    try {
      const t = new RelayClientTransport({
        ...options,
        fetchImpl: (async () => new Response(null, { status: 413 })) as typeof fetch,
      });
      await t.send({ jsonrpc: "2.0", id: 1, result: {} }).catch(() => undefined);
    } finally {
      process.stderr.write = real;
    }
    assert.match(written, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z things-mcp relay: /m);
  });
});
