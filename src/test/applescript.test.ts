import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  areaTodosScript,
  AS_HELPERS,
  AppleScriptError,
  deadlineWindowScript,
  parseTodoPage,
  projectTodosScript,
  runRead,
  runScript,
  searchTodosScript,
  summarizeStderr,
  tagTodosScript,
  todoListBulkScript,
  todoListScript,
} from "../applescript.js";

/**
 * Lines of `script` that sit outside both `tell application "Things3"` and
 * `using terms from application "Things3"`. Things' own terms only compile
 * inside one of those.
 */
function linesOutsideThings(script: string): string[] {
  const outside: string[] = [];
  let depth = 0;
  for (const raw of script.split("\n")) {
    const line = raw.trim();
    if (/^(tell|using terms from) application "Things3"$/.test(line)) {
      depth++;
      continue;
    }
    if (depth > 0 && /^end (tell|using terms from)$/.test(line)) {
      depth--;
      continue;
    }
    if (depth === 0) outside.push(line);
  }
  return outside;
}

const THINGS_TERMS = [/\bdue date\b/, /\bactivation date\b/, /\btag names\b/, /\bstatus of\b/, /\barea of\b/, /\bproject of\b/, /\bto dos\b/];

const LIST_READS: Record<string, string> = {
  "a list": todoListScript("Today"),
  "a list in one go": todoListBulkScript("Today"),
  "a page of a list in one go": todoListBulkScript("Logbook", { offset: 100, limit: 50 }),
  "a project": projectTodosScript({ id: "p" }),
  "a project in one go": projectTodosScript({ id: "p" }, undefined, true),
  "an area": areaTodosScript({ name: "Home" }),
  "a tag": tagTodosScript("x"),
  "a deadline window": deadlineWindowScript(7),
  "a search": searchTodosScript("tax", 50),
};

/** The part of a script after its shared handlers. */
const body = (script: string) => script.slice(script.lastIndexOf('\ntell application "Things3"\n'));

describe("scripts that read a list of to-dos", () => {
  for (const [what, script] of Object.entries(LIST_READS)) {
    it(`never loop over a live reference to the list: ${what}`, () => {
      // "repeat with t in to dos of list X" makes Things work the list out
      // again for every property of every row, and mixes rows if it changes.
      assert.doesNotMatch(script, /repeat with \w+ in \(?(get )?to dos/);
    });

    it(`close every block they open: ${what}`, () => {
      const open: string[] = [];
      for (const line of script.split("\n").map((l) => l.trim())) {
        const end = /^end (tell|using terms from|repeat|if|try|\w+)$/.exec(line);
        if (end && end[1] !== "of") {
          assert.equal(open.pop(), end[1], `unbalanced at: ${line}`);
          continue;
        }
        const start =
          /^(tell) (?!.* to )/.exec(line) ?? /^(using terms from) /.exec(line) ?? /^(repeat|try)\b/.exec(line) ??
          /^(if) .* then$/.exec(line) ?? /^on (?!error)(\w+)\(/.exec(line);
        if (start) open.push(start[1]!);
      }
      assert.deepEqual(open, []);
    });
  }

  it("ask for a whole list that fits the page as one set of records", () => {
    const script = body(todoListBulkScript("Today"));
    assert.match(script, /if lastWanted is total then\s+set theProps to properties of to dos of list "Today"/);
    assert.doesNotMatch(script, /todoRow/);
  });

  it("ask only for the page of a longer list", () => {
    const script = body(todoListBulkScript("Logbook", { offset: 100, limit: 50 }));
    assert.match(script, /set lastWanted to 150\n/);
    assert.match(script, /if lastWanted is greater than 100 then/);
    assert.match(script, /properties of \(to dos 101 thru lastWanted of list "Logbook"\)/);
    assert.doesNotMatch(script, /properties of to dos of/);
    assert.match(script, /if \(count of theProps\) is not \(lastWanted - 100\) then error/);
  });

  it("keep the one-go handlers out of the scripts they fall back to", () => {
    assert.doesNotMatch(todoListScript("Today") + projectTodosScript({ id: "p" }), /recordRow|properties of/);
  });
});

describe("AppleScript scripts", () => {
  it("compile Things terms only inside a Things block", () => {
    for (const script of [AS_HELPERS, ...Object.values(LIST_READS)]) {
      for (const line of linesOutsideThings(script)) {
        for (const term of THINGS_TERMS) {
          assert.ok(!term.test(line), `Things term outside a Things block: ${line}`);
        }
      }
    }
  });

  it("keep the todoRow handler inside using terms from", () => {
    const helpers = AS_HELPERS.trim();
    assert.match(helpers, /^using terms from application "Things3"/);
    assert.match(helpers, /end using terms from$/);
  });

  it("read deadlines without a whose clause, which fails on a to-do with no deadline", () => {
    const script = deadlineWindowScript(7);
    assert.doesNotMatch(script, /\bwhose\b/);
    assert.match(script, /set theTodos to to dos of list \(listRef as string\)/);
    assert.match(script, /\{"Inbox", "Anytime", "Upcoming", "Someday"\}/);
    assert.match(script, /try\s+set d to due date of t\s+end try/);
    assert.match(script, /if d is not missing value then\s+if d is less than or equal to cutoff/);
  });

  it("compute the cutoff outside the Things block", () => {
    assert.ok(linesOutsideThings(deadlineWindowScript(3)).includes("set cutoff to (current date) + 3 * days"));
  });

  it("escape the list name", () => {
    for (const script of [todoListScript('To"day'), todoListBulkScript('To"day')]) assert.match(script, /list "To\\"day"/);
  });
});

describe("runScript", () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "osascript-"));
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  function fake(name: string, body: string): string {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  }

  it("returns stdout on success", async () => {
    assert.equal(await runScript("x", { command: fake("ok", 'printf "hello"') }), "hello");
  });

  it("puts osascript's error line in the message", async () => {
    const cmd = fake("fail", 'echo "123:130: syntax error: Expected end of line but found class name. (-2741)" >&2; exit 1');
    await assert.rejects(runScript("x", { command: cmd }), (err: unknown) => {
      assert.ok(err instanceof AppleScriptError);
      assert.equal(err.message, "osascript exited 1: 123:130: syntax error: Expected end of line but found class name. (-2741)");
      return true;
    });
  });

  it("stops a script that runs too long and says so", async () => {
    const cmd = fake("slow", "exec sleep 5");
    await assert.rejects(runScript("x", { command: cmd, timeoutMs: 200 }), /did not finish within 1 s/);
  });

  it("starts the next read only when a stuck one has been killed", async () => {
    const pid = join(dir, "pid");
    const stuck = fake("stuck", `echo $$ > ${pid}; exec sleep 5`);
    const next = fake("next", `if kill -0 "$(cat ${pid})" 2>/dev/null; then printf overlap; else printf alone; fi`);
    const first = assert.rejects(
      runRead("x", { command: stuck, timeoutMs: 300 }),
      /^Error: Things did not answer within 1 s\. Nothing was read or changed\. .*try again in a minute/,
    );
    assert.equal(await runRead("x", { command: next }), "alone");
    await first;
  });

  it("summarizes stderr to its first non-empty line, capped", () => {
    assert.equal(summarizeStderr("\n  first line  \nsecond"), "first line");
    assert.equal(summarizeStderr("x".repeat(400)).length, 303);
    assert.equal(summarizeStderr(""), "");
  });
});

// Read-only, on a Mac with Things open: THINGS_LIVE=1 npm test
describe("against the real Things", { skip: process.env.THINGS_LIVE !== "1" }, () => {
  for (const list of ["Inbox", "Today", "Upcoming", "Anytime", "Someday", "Logbook"]) {
    for (const page of [{ offset: 0, limit: 100 }, { offset: 2, limit: 5 }]) {
      it(`reads ${list} from ${page.offset} the same in one go as item by item`, async () => {
        const [bulk, each] = [todoListBulkScript(list, page), todoListScript(list, page)];
        const read = async (script: string) => parseTodoPage(await runScript(script), list);
        assert.deepEqual(await read(bulk), await read(each));
      });
    }
  }
});
