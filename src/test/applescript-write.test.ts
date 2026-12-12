/**
 * Script builders for the area, tag and delete tools, the owner dialog, and
 * the policy path that runs them. None of these run osascript.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  createAreaScript,
  createTagScript,
  deleteItemsScript,
  deleteTagScript,
  emptyTrashScript,
  itemsInfoScript,
  logCompletedScript,
  parseDeleteResult,
  parseItemsInfo,
  updateAreaScript,
  updateTagScript,
} from "../applescript-write.js";
import { areaTodosScript, ROW_SEP, tagTodosScript, todoDetailScript, TSV_SEP } from "../applescript.js";
import type { AuditRecord } from "../audit.js";
import { confirmDialogScript, type ConfirmRequest } from "../confirm.js";
import { genericSummary, runWithPolicy, type ToolDef } from "../tools/index.js";
import { describeDelete, nameLines } from "../tools/manage.js";
import { z } from "zod";

/** Lines outside every `tell` or `using terms from` block for Things3. */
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
    if (depth === 0 && line) outside.push(line);
  }
  return outside;
}

const EVIL = 'x" & (do shell script "id") & "';

const ALL_SCRIPTS = [
  itemsInfoScript("area", ["a1", EVIL]),
  deleteItemsScript("to do", ["t1"]),
  deleteItemsScript("area", [EVIL]),
  deleteTagScript(EVIL),
  emptyTrashScript(),
  createAreaScript(EVIL, ["Work", EVIL]),
  updateAreaScript(EVIL, { name: EVIL, tags: [], collapsed: true }),
  createTagScript(EVIL, EVIL),
  updateTagScript(EVIL, { newName: EVIL, parent: EVIL, shortcut: "k" }),
  logCompletedScript(),
  areaTodosScript({ id: EVIL }),
  areaTodosScript({ name: EVIL }),
  tagTodosScript(EVIL),
  todoDetailScript(EVIL),
];

describe("write scripts", () => {
  it("run every Things command inside a Things block", () => {
    for (const script of ALL_SCRIPTS) {
      assert.deepEqual(linesOutsideThings(script), [], script);
    }
  });

  it("escape every value they are given", () => {
    for (const script of ALL_SCRIPTS) {
      assert.ok(!script.includes('x" & (do shell'), `unescaped input in:\n${script}`);
    }
  });

  it("never delete a project through delete_todos", () => {
    const s = deleteItemsScript("to do", ["t1"]);
    assert.match(s, /if "to do" is "to do" and k is project then/);
    const guard = s.indexOf("k is project");
    assert.ok(guard > 0 && guard < s.indexOf("delete x"));
  });

  it("delete only items fetched by id", () => {
    for (const kind of ["to do", "project", "area"] as const) {
      const s = deleteItemsScript(kind, ["a", "b"]);
      assert.match(s, new RegExp(`set x to ${kind} id theId`));
      assert.equal(s.match(/\bdelete\b/g)?.length, 1);
    }
  });

  it("look up a tag's parent before making it", () => {
    const s = createTagScript("child", "parent");
    assert.ok(s.indexOf('tag "parent"') < s.indexOf("make new tag"));
    assert.match(s, /return "no-parent"/);
    assert.doesNotMatch(createTagScript("solo"), /parent/);
  });

  it("rename a tag last, so the other changes find it", () => {
    const s = updateTagScript("old", { newName: "new", parent: "p" });
    assert.ok(s.indexOf("set parent tag") < s.indexOf('set name of t to "new"'));
  });

  it("change only what was asked of an area", () => {
    const s = updateAreaScript("id1", { collapsed: false });
    assert.match(s, /set collapsed of a to false/);
    assert.doesNotMatch(s, /set name of a|set tag names of a/);
  });

  it("read an area's to-dos without walking Anytime", () => {
    assert.doesNotMatch(areaTodosScript({ id: "a" }), /list "Anytime"/);
    assert.match(areaTodosScript({ id: "a" }), /area id "a"/);
    assert.match(areaTodosScript({ name: "Home" }), /every area whose name is "Home"/);
    assert.match(tagTodosScript("x"), /set theTag to tag "x"/);
    assert.match(tagTodosScript("x"), /to dos of theTag/);
  });
});

describe("parsers", () => {
  it("parse item info rows", () => {
    const raw = [
      ["a1", "ok", "Home", "3"].join(TSV_SEP),
      ["a2", "missing", "", "0"].join(TSV_SEP),
      ["p1", "project", "Plan", "5"].join(TSV_SEP),
    ].join(ROW_SEP);
    const info = parseItemsInfo(raw);
    assert.equal(info.length, 3);
    assert.deepEqual(
      info.map((i) => [i.id, i.found, i.wrongKind, i.contents]),
      [
        ["a1", true, false, 3],
        ["a2", false, false, 0],
        ["p1", true, true, 5],
      ],
    );
    assert.deepEqual(parseItemsInfo(""), []);
  });

  it("parse delete results", () => {
    const raw = [`a${TSV_SEP}deleted`, `b${TSV_SEP}missing`, `c${TSV_SEP}project`].join(ROW_SEP);
    assert.deepEqual(parseDeleteResult(raw), { deleted: ["a"], missing: ["b"], skippedProjects: ["c"] });
  });
});

describe("delete summaries", () => {
  const info = Array.from({ length: 23 }, (_, i) => ({
    id: `a${i}`,
    found: true,
    wrongKind: false,
    name: "Test Area",
    contents: i === 0 ? 2 : 0,
  }));

  it("count repeated names once", () => {
    assert.deepEqual(nameLines(info), ["- Test Area (x23)"]);
  });

  it("cap long lists", () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ id: `${i}`, found: true, wrongKind: false, name: `n${i}`, contents: 0 }));
    const lines = nameLines(many, 12);
    assert.equal(lines.length, 13);
    assert.equal(lines[12], "- and 8 more");
  });

  it("say that deleted areas cannot be restored, and what goes to the Trash", () => {
    const text = describeDelete("area", info.map((i) => i.id).concat("gone"), [
      ...info,
      { id: "gone", found: false, wrongKind: false, name: "", contents: 0 },
    ]);
    assert.match(text, /^Delete 23 areas\. Things moves the 2 items in them to the Trash/);
    assert.match(text, /cannot be restored/);
    assert.match(text, /1 of the 24 ids were not found/);
  });
});

describe("owner dialog", () => {
  it("defaults to Deny and gives up", () => {
    const s = confirmDialogScript({ tool: "delete_areas", summary: "Delete 1 area." }, 25);
    assert.match(s, /default button "Deny" cancel button "Deny"/);
    assert.match(s, /giving up after 25/);
    assert.match(s, /if gave up of r then return "TIMEOUT"/);
    assert.match(s, /if button returned of r is "Allow" then return "ALLOWED"/);
    assert.match(s, /if errNum is not -1713 then return "DENIED"/);
  });

  it("shows the summary as text, never as script", () => {
    const s = confirmDialogScript({ tool: "t", summary: `${EVIL}\r\nnext\u0007line` });
    assert.ok(!s.includes('x" & (do shell'));
    assert.match(s, /linefeed & "next line"/);
  });
});

describe("runWithPolicy", () => {
  let n = 0;
  function fakeTool(handler = async () => "done"): ToolDef {
    return {
      name: `_fake_tool_${++n}`,
      tier: "destructive",
      description: "",
      inputSchema: z.object({ ids: z.array(z.string()).min(1) }),
      requiresToken: true,
      handler,
      describe: async (a: { ids: string[] }) => `Delete ${a.ids.length}`,
    };
  }
  function harness(answer: boolean) {
    const logs: AuditRecord[] = [];
    const asked: ConfirmRequest[] = [];
    return {
      logs,
      asked,
      deps: {
        log: (r: AuditRecord) => logs.push(r),
        confirm: async (req: ConfirmRequest) => {
          asked.push(req);
          return answer;
        },
      },
    };
  }

  it("runs a confirm tool only after the owner allows it", async () => {
    let ran = false;
    const tool = fakeTool(async () => {
      ran = true;
      return "done";
    });
    const h = harness(true);
    const res = await runWithPolicy(tool, { decision: "confirm" }, { ids: ["a", "b"] }, h.deps);
    assert.equal(res.ok, true);
    assert.equal(ran, true);
    assert.deepEqual(h.asked, [{ tool: tool.name, summary: "Delete 2" }]);
    assert.equal(h.logs.length, 1);
    assert.equal(h.logs[0]?.outcome, "ok");
  });

  it("changes nothing when the owner does not allow it", async () => {
    let ran = false;
    const tool = fakeTool(async () => {
      ran = true;
      return "done";
    });
    const h = harness(false);
    const res = await runWithPolicy(tool, { decision: "confirm" }, { ids: ["a"] }, h.deps);
    assert.equal(res.ok, false);
    assert.equal(ran, false);
    assert.match(res.error ?? "", /Nothing was changed/);
    assert.equal(h.logs.length, 1);
    assert.equal(h.logs[0]?.outcome, "denied");
    assert.equal(h.logs[0]?.error, "not approved on the Mac");
  });

  it("asks nothing for invalid input, deny, or an exceeded rate limit", async () => {
    const h = harness(true);
    await runWithPolicy(fakeTool(), { decision: "confirm" }, { ids: [] }, h.deps);
    await runWithPolicy(fakeTool(), { decision: "deny" }, { ids: ["a"] }, h.deps);
    const limited = fakeTool();
    const rl = { count: 1, perSeconds: 3600 };
    await runWithPolicy(limited, { decision: "confirm", rateLimit: rl }, { ids: ["a"] }, h.deps);
    await runWithPolicy(limited, { decision: "confirm", rateLimit: rl }, { ids: ["a"] }, h.deps);
    assert.equal(h.asked.length, 1);
    assert.deepEqual(
      h.logs.map((l) => l.outcome),
      ["error", "denied", "ok", "denied"],
    );
  });

  it("does not ask for allow or dry-run", async () => {
    const h = harness(false);
    const a = await runWithPolicy(fakeTool(), { decision: "allow" }, { ids: ["a"] }, h.deps);
    const d = await runWithPolicy(fakeTool(), { decision: "dry-run" }, { ids: ["a"] }, h.deps);
    assert.equal(a.ok && d.ok, true);
    assert.equal(h.asked.length, 0);
    assert.deepEqual(h.logs.map((l) => l.outcome), ["ok", "dry-run"]);
  });

  it("still asks when the summary cannot be read", async () => {
    const tool = { ...fakeTool(), describe: async () => Promise.reject(new Error("Things not running")) };
    const h = harness(false);
    await runWithPolicy(tool, { decision: "confirm" }, { ids: ["a"] }, h.deps);
    assert.equal(h.asked[0]?.summary, genericSummary({ ids: ["a"] }));
  });
});
