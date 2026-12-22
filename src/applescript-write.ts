/**
 * AppleScript bridge for the changes the Things URL scheme cannot make:
 * deleting to-dos, projects, areas and tags, emptying the Trash, creating and
 * editing areas and tags, and logging completed items (D-017).
 *
 * Reads stay in applescript.ts. Every script here is built by a pure function
 * so the tests can check its shape without a Mac, and run by `runScript`.
 *
 * Results come back as plain lines the caller parses; nothing here returns
 * or logs titles beyond what the caller asked for.
 */

import { escapeAppleScript, RAISE_UNLESS_MISSING, ROW_SEP, runScript, TSV_SEP } from "./applescript.js";

export type ItemKind = "to do" | "project" | "area";

/** Most ids one call may touch. Keeps a confirm dialog honest and short. */
export const MAX_BATCH = 50;

// ----------------------------- inspection ----------------------------------

export interface ItemInfo {
  id: string;
  found: boolean;
  /** For "to do": true when the id belongs to a project instead. */
  wrongKind: boolean;
  name: string;
  /** To-dos (and, for an area, projects) inside it; 0 for a to-do. */
  contents: number;
}

/**
 * One row per id: whether it exists as `kind`, its name and how much is in
 * it. Used to build the confirmation summary and to refuse ids that are not
 * what the tool says it deletes.
 */
export function itemsInfoScript(kind: ItemKind, ids: string[]): string {
  const idList = ids.map((id) => `"${escapeAppleScript(id)}"`).join(", ");
  return `tell application "Things3"
  set rows to {}
  repeat with idRef in {${idList}}
    set theId to idRef as string
    try
      set x to ${kind} id theId
      set nm to name of x
      set k to class of x
    ${RAISE_UNLESS_MISSING}
      set end of rows to theId & "${TSV_SEP}missing${TSV_SEP}${TSV_SEP}0"
      set x to missing value
    end try
    if x is not missing value then
      set n to 0
      try
        set n to count of to dos of x
      end try
      set state to "ok"
      if "${kind}" is "to do" and k is project then set state to "project"
      set end of rows to theId & "${TSV_SEP}" & state & "${TSV_SEP}" & nm & "${TSV_SEP}" & (n as string)
    end if
  end repeat
  set AppleScript's text item delimiters to "${ROW_SEP}"
  return rows as string
end tell
`;
}

export function parseItemsInfo(raw: string): ItemInfo[] {
  const text = raw.replace(/\s+$/, "");
  if (!text) return [];
  return text.split(ROW_SEP).map((row) => {
    const [id, state, name, count] = row.split(TSV_SEP);
    return {
      id: (id ?? "").trim(),
      found: state === "ok" || state === "project",
      wrongKind: state === "project",
      name: name ?? "",
      contents: parseInt(count ?? "0", 10) || 0,
    };
  });
}

export async function getItemsInfo(kind: ItemKind, ids: string[]): Promise<ItemInfo[]> {
  return parseItemsInfo(await runScript(itemsInfoScript(kind, ids)));
}

// ------------------------------- deletes -----------------------------------

/**
 * Deletes each id that exists as `kind`. Things moves deleted to-dos and
 * projects to its Trash. A deleted area is gone, and Things moves what was in
 * it to the Trash. Ids that are missing, or a project's id passed as a to-do,
 * are skipped and reported.
 */
export function deleteItemsScript(kind: ItemKind, ids: string[]): string {
  const idList = ids.map((id) => `"${escapeAppleScript(id)}"`).join(", ");
  return `tell application "Things3"
  set rows to {}
  repeat with idRef in {${idList}}
    set theId to idRef as string
    try
      set x to ${kind} id theId
      set k to class of x
      if "${kind}" is "to do" and k is project then
        set end of rows to theId & "${TSV_SEP}project"
      else
        delete x
        set end of rows to theId & "${TSV_SEP}deleted"
      end if
    ${RAISE_UNLESS_MISSING}
      set end of rows to theId & "${TSV_SEP}missing"
    end try
  end repeat
  set AppleScript's text item delimiters to "${ROW_SEP}"
  return rows as string
end tell
`;
}

export interface DeleteResult {
  deleted: string[];
  missing: string[];
  /** Ids passed to delete_todo that belong to projects; left alone. */
  skippedProjects: string[];
}

export function parseDeleteResult(raw: string): DeleteResult {
  const out: DeleteResult = { deleted: [], missing: [], skippedProjects: [] };
  const text = raw.replace(/\s+$/, "");
  if (!text) return out;
  for (const row of text.split(ROW_SEP)) {
    const [id, state] = row.split(TSV_SEP);
    const clean = (id ?? "").trim();
    if (state === "deleted") out.deleted.push(clean);
    else if (state === "project") out.skippedProjects.push(clean);
    else out.missing.push(clean);
  }
  return out;
}

export async function deleteItems(kind: ItemKind, ids: string[]): Promise<DeleteResult> {
  return parseDeleteResult(await runScript(deleteItemsScript(kind, ids), { write: true }));
}

/** Tags have unique names in Things, so a tag is found by name. */
export function deleteTagScript(name: string): string {
  return `tell application "Things3"
  try
    set t to tag "${escapeAppleScript(name)}"
    get name of t
  ${RAISE_UNLESS_MISSING}
    return "missing"
  end try
  delete t
  return "deleted"
end tell
`;
}

export async function deleteTag(name: string): Promise<boolean> {
  return (await runScript(deleteTagScript(name), { write: true })).trim() === "deleted";
}

export function tagInfoScript(name: string): string {
  return `tell application "Things3"
  try
    set t to tag "${escapeAppleScript(name)}"
    get name of t
  ${RAISE_UNLESS_MISSING}
    return "missing"
  end try
  set n to 0
  try
    set n to count of to dos of t
  end try
  return "ok${TSV_SEP}" & (n as string)
end tell
`;
}

export async function getTagUsage(name: string): Promise<number | null> {
  const [state, count] = (await runScript(tagInfoScript(name))).trim().split(TSV_SEP);
  if (state !== "ok") return null;
  return parseInt(count ?? "0", 10) || 0;
}

export function emptyTrashScript(): string {
  return `tell application "Things3"
  empty trash
end tell
`;
}

export async function emptyTrash(): Promise<void> {
  await runScript(emptyTrashScript(), { write: true });
}

export function trashCountScript(): string {
  return `tell application "Things3"
  return (count of to dos of list "Trash") as string
end tell
`;
}

export async function getTrashCount(): Promise<number> {
  return parseInt((await runScript(trashCountScript())).trim(), 10) || 0;
}

// ------------------------------ areas --------------------------------------

export function createAreaScript(name: string, tags?: string[]): string {
  const tagLine = tags && tags.length > 0
    ? `\n  set tag names of a to "${escapeAppleScript(tags.join(", "))}"`
    : "";
  return `tell application "Things3"
  set a to make new area with properties {name:"${escapeAppleScript(name)}"}${tagLine}
  return id of a
end tell
`;
}

export async function createArea(name: string, tags?: string[]): Promise<string> {
  return (await runScript(createAreaScript(name, tags), { write: true })).trim();
}

export interface AreaChanges {
  name?: string;
  tags?: string[];
  collapsed?: boolean;
}

export function updateAreaScript(id: string, changes: AreaChanges): string {
  const lines: string[] = [];
  if (changes.name !== undefined) lines.push(`set name of a to "${escapeAppleScript(changes.name)}"`);
  if (changes.tags !== undefined) lines.push(`set tag names of a to "${escapeAppleScript(changes.tags.join(", "))}"`);
  if (changes.collapsed !== undefined) lines.push(`set collapsed of a to ${changes.collapsed ? "true" : "false"}`);
  return `tell application "Things3"
  try
    set a to area id "${escapeAppleScript(id)}"
    get name of a
  ${RAISE_UNLESS_MISSING}
    return "missing"
  end try
${lines.map((l) => `  ${l}`).join("\n")}
  return "updated"
end tell
`;
}

export async function updateArea(id: string, changes: AreaChanges): Promise<boolean> {
  return (await runScript(updateAreaScript(id, changes), { write: true })).trim() === "updated";
}

// ------------------------------- tags --------------------------------------

/** The parent is looked up first, so a missing parent creates nothing. */
export function createTagScript(name: string, parent?: string): string {
  const parentLookup = parent
    ? `  try
    set p to tag "${escapeAppleScript(parent)}"
    get name of p
  ${RAISE_UNLESS_MISSING}
    return "no-parent"
  end try
`
    : "";
  const parentSet = parent ? "\n  set parent tag of t to p" : "";
  return `tell application "Things3"
${parentLookup}  set t to make new tag with properties {name:"${escapeAppleScript(name)}"}${parentSet}
  return "created"
end tell
`;
}

export async function createTag(name: string, parent?: string): Promise<"created" | "no-parent"> {
  const out = (await runScript(createTagScript(name, parent), { write: true })).trim();
  if (out === "created" || out === "no-parent") return out;
  throw new Error(`unexpected answer from Things: ${out.slice(0, 80)}`);
}

export interface TagChanges {
  newName?: string;
  parent?: string;
  shortcut?: string;
}

export function updateTagScript(name: string, changes: TagChanges): string {
  const lines: string[] = [];
  if (changes.parent !== undefined) {
    lines.push(`try
    set p to tag "${escapeAppleScript(changes.parent)}"
    get name of p
  ${RAISE_UNLESS_MISSING}
    return "no-parent"
  end try`);
    lines.push("set parent tag of t to p");
  }
  if (changes.shortcut !== undefined) lines.push(`set keyboard shortcut of t to "${escapeAppleScript(changes.shortcut)}"`);
  // Rename last, so the lookups above still find the tag by its old name.
  if (changes.newName !== undefined) lines.push(`set name of t to "${escapeAppleScript(changes.newName)}"`);
  return `tell application "Things3"
  try
    set t to tag "${escapeAppleScript(name)}"
    get name of t
  ${RAISE_UNLESS_MISSING}
    return "missing"
  end try
${lines.map((l) => `  ${l}`).join("\n")}
  return "updated"
end tell
`;
}

export async function updateTag(name: string, changes: TagChanges): Promise<"updated" | "missing" | "no-parent"> {
  const out = (await runScript(updateTagScript(name, changes), { write: true })).trim();
  if (out === "updated" || out === "missing" || out === "no-parent") return out;
  throw new Error(`unexpected answer from Things: ${out.slice(0, 80)}`);
}

// ------------------------------ logbook ------------------------------------

/** Moves completed and canceled items to the Logbook now, as the app does on its schedule. */
export function logCompletedScript(): string {
  return `tell application "Things3"
  log completed now
end tell
`;
}

export async function logCompleted(): Promise<void> {
  await runScript(logCompletedScript(), { write: true });
}
