// The guarantees an unattended client relies on (D-021). `osascript`, `open`
// and the Keychain are replaced by fakes; nothing here talks to Things.
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { getEventListeners } from "node:events";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { AppleScriptError, AppleScriptTimeoutError, AS_HELPERS, ROW_SEP, TSV_SEP, searchTodosScript, setScriptExecForTests, todoListScript } from "../applescript.js";
import {
  createTagScript,
  deleteItemsScript,
  deleteTagScript,
  updateAreaScript,
  updateTagScript,
} from "../applescript-write.js";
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
  const named = /return name of (?:to do|project) id "([^"]*)"/.exec(script);
  if (named) return `${things.find((t) => t.id === named[1])!.name}\n`;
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

describe("a write that changed nothing says so", () => {
  const answers: [string, Record<string, unknown>, string, RegExp][] = [
    ["delete_tag", { name: "nope" }, "missing", /^Tag not found: "nope"\. Nothing was changed\.$/],
    ["update_area", { id: "bad", name: "x" }, "missing", /^Area not found: id bad\. Nothing was changed\.$/],
    ["create_tag", { name: "a", parent: "bad" }, "no-parent", /^Parent tag not found: "bad"\. Nothing was changed\.$/],
    ["update_tag", { name: "nope", newName: "x" }, "missing", /^Tag not found: "nope"\. Nothing was changed\.$/],
    ["update_tag", { name: "a", parent: "bad" }, "no-parent", /^Parent tag not found: "bad"\. Nothing was changed\.$/],
  ];
  for (const [name, args, answer, message] of answers) {
    it(`${name} answered "${answer}"`, async () => {
      setScriptExecForTests(async () => answer);
      const res = await call(name, args);
      assert.equal(res.ok, false);
      assert.match(res.error!, message);
    });
  }

  const refused = () => {
    throw new AppleScriptError(
      "osascript exited 1",
      "execution error: Not authorized to send Apple events to Things3. (-1743)",
    );
  };

  for (const [name, args] of [
    ["empty_trash", {}],
    ["delete_tag", { name: "x" }],
    ["add_todo", { title: "x" }],
  ] as const) {
    it(`${name} without Automation permission was not run`, async () => {
      setScriptExecForTests(async () => refused());
      const res = await call(name, args);
      assert.match(res.error!, /^Not run: .*Privacy & Security > Automation.*Nothing was changed\.$/);
      assert.deepEqual(opened, []);
    });
  }

  it("stays unknown when permission is refused after the URL was sent", async () => {
    setScriptExecForTests(async (s) => (opened.length > 0 ? refused() : fakeThings(s)));
    const res = await call("add_todo", { title: "x" });
    assert.match(res.error!, /^Outcome unknown: /);
  });

  it("does not let a lookup read a permission error as \"missing\"", () => {
    for (const script of [
      deleteItemsScript("to do", ["t"]),
      deleteTagScript("t"),
      updateAreaScript("a", { name: "n" }),
      createTagScript("c", "p"),
      updateTagScript("t", { parent: "p" }),
    ]) {
      const handlers = script.match(/on error.*\n.*/g)!;
      for (const handler of handlers) assert.match(handler, /errNum is in \{-1743,.*then error/);
    }
  });
});

describe("concurrent creates", () => {
  it("each get their own id", async () => {
    let n = 0;
    // Things shows the item a little after `open` returns.
    onOpen = () => {
      const id = `new${++n}`;
      setTimeout(() => things.push({ id, kind: "to do", name: "Same" }), 5);
    };
    createWait.timeoutMs = 500;
    const [a, b] = await Promise.all([call("add_todo", { title: "Same" }), call("add_todo", { title: "Same" })]);
    assert.deepEqual(a.data?.ids, ["new1"]);
    assert.deepEqual(b.data?.ids, ["new2"]);
  });

  it("send nothing when the budget runs out waiting for the one ahead", async () => {
    createWait.timeoutMs = 150;
    const first = call("add_todo", { title: "first" });
    const second = await call("add_todo", { title: "second" }, 30);
    assert.match(second.error!, /did not finish within.*nothing was changed/);
    await first;
    assert.equal(opened.length, 1);
    // The queue is free again.
    onOpen = () => things.push({ id: "t3", kind: "to do", name: "third" });
    assert.equal((await call("add_todo", { title: "third" })).data?.id, "t3");
    assert.equal(opened.length, 2);
  });
});

describe("bulk_create", () => {
  const todo = (title: string) => ({ type: "to-do", attributes: { title } });

  it("sends the trimmed title it searches for", async () => {
    onOpen = () => things.push({ id: "t1", kind: "to do", name: "Pack" });
    const res = await call("bulk_create", { data: [todo("  Pack ")] });
    assert.deepEqual(res.data?.ids, ["t1"]);
    const sent = new URL(opened[0]!.at(-1)!).searchParams.get("data")!;
    assert.deepEqual(JSON.parse(sent), [todo("Pack")]);
  });

  it("refuses a title of more than one line", async () => {
    const res = await call("bulk_create", { data: [todo("a\nb")] });
    assert.match(res.error!, /A title is one line/);
    assert.deepEqual(opened, []);
  });

  it("takes 50 items and no more", async () => {
    const schema = tool("bulk_create").inputSchema;
    assert.equal(schema.safeParse({ data: Array(50).fill(todo("x")) }).success, true);
    const res = await call("bulk_create", { data: Array(51).fill(todo("x")) });
    assert.match(res.error!, /at most 50 items per call/);
    assert.deepEqual(opened, []);
  });
});

describe("duplicate", () => {
  for (const [name, kind] of [["update_todo", "to do"], ["update_project", "project"]] as const) {
    it(`${name} finds the copy of a name with a tab in it`, async () => {
      things = [{ id: "a", kind, name: "Plan\tB " }];
      setScriptExecForTests(async (s) => {
        // As the real script does, the row has the tab cleaned out.
        const out = fakeThings(s);
        return s.includes("set theKind") ? ["a", kind, "Plan B "].join(TSV_SEP) : out;
      });
      onOpen = () => things.push({ id: "copy", kind, name: "Plan\tB " });
      const res = await call(name, { id: "a", duplicate: true });
      assert.equal(res.data?.id, "copy");
    });
  }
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
    assert.match(scripts[0]!, /to dos 3 thru lastWanted of list "Logbook"/);
    assert.match(scripts[0]!, /set lastWanted to 4\n/);
    assert.equal(res.data!.total, 7);
    assert.equal(res.data!.nextOffset, 4);
  });

  it("reads 100 by default", async () => {
    answer("0" + ROW_SEP);
    const res = await call("list_todos", { from: "anytime" });
    assert.match(scripts[0]!, /set lastWanted to 100\n/);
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

describe("reading a list in one go", () => {
  const failed = (stderr: string) => new AppleScriptError(`osascript exited 1: ${stderr}`, stderr);
  const page = ["1", ["t1", "Call", "open", "", "", "", "", "", "", "", ""].join(TSV_SEP)].join(ROW_SEP);

  async function withLog<T>(fn: () => Promise<T>): Promise<{ value: T; log: string }> {
    const real = process.stderr.write;
    let log = "";
    process.stderr.write = ((chunk: unknown) => ((log += String(chunk)), true)) as typeof process.stderr.write;
    try {
      return { value: await fn(), log };
    } finally {
      process.stderr.write = real;
    }
  }

  for (const args of [{ from: "today" }, { from: "project", id: "p" }]) {
    it(`reads item by item when it fails (${args.from}), and logs only the error number`, async () => {
      setScriptExecForTests(async (s) => {
        scripts.push(s);
        if (s.includes("properties of")) throw failed("9:20: execution error: Can’t make name of {Private title} (-1700)");
        return page;
      });
      const { value: res, log } = await withLog(() => call("list_todos", args));
      assert.equal(res.ok, true);
      assert.deepEqual((res.data!.items as { id: string }[]).map((t) => t.id), ["t1"]);
      assert.equal(scripts.length, 2);
      assert.match(scripts[1]!, /my todoRow\(t\)/);
      assert.match(log, /failed \(-1700\); reading it item by item/);
      assert.doesNotMatch(log, /Private/);
    });
  }

  for (const code of [-1743, -600, -609, -1712]) {
    it(`does not try again when Things cannot be reached (${code})`, async () => {
      setScriptExecForTests(async (s) => {
        scripts.push(s);
        throw failed(`execution error: no (${code})`);
      });
      const res = await call("list_todos", { from: "today" });
      assert.equal(res.ok, false);
      assert.equal(scripts.length, 1);
    });
  }

  it("says what to do when Things does not answer in time, and does not try again", async () => {
    setScriptExecForTests(async (s) => {
      scripts.push(s);
      throw new AppleScriptTimeoutError(45, "");
    });
    const res = await call("list_todos", { from: "today" });
    assert.match(res.error!, /^Things did not answer within 45 s\. Nothing was read or changed\. .*try again in a minute/);
    assert.equal(scripts.length, 1);
  });
});

describe("reads take turns", () => {
  const slowReads = (ms: number) => {
    const seen = { running: 0, most: 0, started: 0 };
    setScriptExecForTests(async (s) => {
      if (/idRef/.test(s)) return fakeThings(s);
      seen.started++;
      seen.most = Math.max(seen.most, ++seen.running);
      await new Promise((r) => setTimeout(r, ms));
      seen.running--;
      return "";
    });
    return seen;
  };

  it("so calls made at once do not slow each other down", async () => {
    const seen = slowReads(5);
    const calls = [call("list_todos", { from: "today" }), call("find_todos", { query: "x" }), call("list_tags", {}), call("snapshot", {})];
    for (const res of await Promise.all(calls)) assert.equal(res.ok, true);
    assert.equal(seen.most, 1);
    assert.equal(seen.started, 6); // a snapshot is three
  });

  it("and one that never got its turn says so, without starting", async () => {
    const seen = slowReads(80);
    const first = call("list_tags", {});
    const second = await call("list_todos", { from: "today" }, 20);
    assert.match(second.error!, /Nothing was read or changed\. .*try again in a minute/);
    await first;
    assert.equal((await call("list_tags", {})).ok, true);
    assert.equal(seen.started, 2);
  });

  it("but a write's check does not wait behind a read", async () => {
    things = [{ id: "t1", kind: "to do", name: "Call" }];
    slowReads(80);
    let readDone = false;
    const read = call("list_tags", {}).then(() => (readDone = true));
    assert.equal((await call("complete_todo", { id: "t1" })).ok, true);
    assert.equal(readDone, false);
    await read;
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
    assert.match(text, /asks the owner on the Mac is refused when nobody is there/);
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
    let guard: NodeJS.Timeout | undefined;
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
      // Not unref'd: the poll's own timers do not keep the test process alive.
      guard = setTimeout(done, 1_000);
    });
    clearTimeout(guard);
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

  it("leaves no abort listener behind each wait", async () => {
    let calls = 0;
    let t: RelayClientTransport | undefined;
    await new Promise<void>((done) => {
      t = new RelayClientTransport({
        ...options,
        unauthorizedRetryMs: 1,
        log: () => undefined,
        fetchImpl: (async (_url: unknown, init: RequestInit) => {
          if (++calls < 5) return new Response(null, { status: 401 });
          done();
          return hang(init.signal!);
        }) as typeof fetch,
      });
      void t.start();
    });
    const { signal } = (t as unknown as { abort: AbortController }).abort;
    assert.deepEqual(getEventListeners(signal, "abort"), []);
    await t!.close();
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
