import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AS_HELPERS, AppleScriptError, deadlineWindowScript, runScript, summarizeStderr, todoListScript } from "../applescript.js";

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

describe("AppleScript scripts", () => {
  it("compile Things terms only inside a Things block", () => {
    for (const script of [AS_HELPERS, todoListScript("Today"), deadlineWindowScript(7)]) {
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
    assert.match(script, /repeat with t in to dos of list \(listRef as string\)/);
    assert.match(script, /\{"Inbox", "Anytime", "Upcoming", "Someday"\}/);
    assert.match(script, /try\s+set d to due date of t\s+end try/);
    assert.match(script, /if d is not missing value then\s+if d is less than or equal to cutoff/);
  });

  it("compute the cutoff outside the Things block", () => {
    assert.ok(linesOutsideThings(deadlineWindowScript(3)).includes("set cutoff to (current date) + 3 * days"));
  });

  it("escape the list name", () => {
    assert.match(todoListScript('To"day'), /list "To\\"day"/);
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

  it("summarizes stderr to its first non-empty line, capped", () => {
    assert.equal(summarizeStderr("\n  first line  \nsecond"), "first line");
    assert.equal(summarizeStderr("x".repeat(400)).length, 303);
    assert.equal(summarizeStderr(""), "");
  });
});
