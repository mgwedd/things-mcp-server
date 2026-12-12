/**
 * Every tool is registered completely: a policy entry, a schema, a tier that
 * matches its token use, and destructive tools that never default to allow.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { loadDefaultPolicy } from "../policy.js";
import { TOOLS, toolAdvertisement } from "../tools/index.js";
import {
  DeleteAreasInput,
  DeleteTodosInput,
  ListAreasInput,
  ListTodosInput,
  UpdateAreaInput,
  UpdateTagInput,
} from "../types.js";

const policy = loadDefaultPolicy();

describe("tool registry", () => {
  it("has unique names", () => {
    const names = TOOLS.map((t) => t.name);
    assert.equal(new Set(names).size, names.length);
  });

  it("gives every tool its own entry in the default policy", () => {
    for (const t of TOOLS) {
      assert.ok(policy.tools[t.name], `${t.name} is missing from config/policy.default.yaml`);
    }
  });

  it("has no policy entries for tools that do not exist", () => {
    const names = new Set(TOOLS.map((t) => t.name));
    for (const name of Object.keys(policy.tools)) {
      assert.ok(names.has(name), `policy entry ${name} has no tool`);
    }
  });

  it("never allows a destructive tool by default", () => {
    const destructive = TOOLS.filter((t) => t.tier === "destructive");
    assert.ok(destructive.length >= 5);
    for (const t of destructive) {
      const decision = policy.tools[t.name]?.decision;
      assert.ok(decision === "confirm" || decision === "deny", `${t.name} defaults to ${decision}`);
      assert.ok(policy.tools[t.name]?.rateLimit, `${t.name} has no rate limit`);
    }
    assert.equal(policy.tools.empty_trash?.decision, "deny");
  });

  it("gates every tool that changes existing data on the token", () => {
    for (const t of TOOLS) {
      if (t.tier === "reorganize" || t.tier === "destructive") {
        assert.equal(t.requiresToken, true, `${t.name} should require the token`);
      }
      if (t.tier === "read" || t.tier === "capture") {
        assert.equal(t.requiresToken, false, `${t.name} should not require the token`);
      }
    }
  });

  it("gives every confirm tool a summary for the dialog", () => {
    for (const t of TOOLS) {
      if (policy.tools[t.name]?.decision === "confirm") {
        assert.equal(typeof t.describe, "function", `${t.name} has no describe`);
      }
    }
  });

  it("advertises policy and hints to clients", () => {
    const del = TOOLS.find((t) => t.name === "delete_areas");
    const read = TOOLS.find((t) => t.name === "list_areas");
    assert.ok(del && read);
    const adDel = toolAdvertisement(del, "confirm");
    assert.match(adDel.description ?? "", /Asks the owner on the Mac/);
    assert.equal(adDel.annotations?.destructiveHint, true);
    assert.equal(adDel.annotations?.readOnlyHint, false);
    assert.match(toolAdvertisement(del, "deny").description ?? "", /Turned off by policy/);
    const adRead = toolAdvertisement(read, "allow");
    assert.equal(adRead.annotations?.readOnlyHint, true);
    assert.doesNotMatch(adRead.description ?? "", /\[/);
    assert.equal(adRead.inputSchema.type, "object");
  });
});

describe("tool schemas", () => {
  it("accepts a batch of 1 to 50 non-empty ids", () => {
    assert.ok(DeleteAreasInput.safeParse({ ids: ["a"] }).success);
    assert.ok(DeleteTodosInput.safeParse({ ids: Array.from({ length: 50 }, (_, i) => `id${i}`) }).success);
    assert.ok(!DeleteAreasInput.safeParse({ ids: [] }).success);
    assert.ok(!DeleteAreasInput.safeParse({ ids: [""] }).success);
    assert.ok(!DeleteTodosInput.safeParse({ ids: Array.from({ length: 51 }, (_, i) => `id${i}`) }).success);
    assert.ok(!DeleteAreasInput.safeParse({}).success);
  });

  it("requires an update to change something", () => {
    assert.ok(!UpdateAreaInput.safeParse({ id: "x" }).success);
    assert.ok(UpdateAreaInput.safeParse({ id: "x", collapsed: true }).success);
    assert.ok(UpdateAreaInput.safeParse({ id: "x", tags: [] }).success);
    assert.ok(!UpdateTagInput.safeParse({ name: "t" }).success);
    assert.ok(UpdateTagInput.safeParse({ name: "t", shortcut: "" }).success);
    assert.ok(!UpdateTagInput.safeParse({ name: "t", shortcut: "ab" }).success);
  });

  it("lists the Trash and areas by id", () => {
    assert.ok(ListTodosInput.safeParse({ from: "trash" }).success);
    assert.deepEqual(ListAreasInput.parse({}), { includeIds: false });
  });
});
