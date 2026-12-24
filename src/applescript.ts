/**
 * AppleScript bridge for read operations against Things3.
 *
 * Things' AppleScript dictionary exposes a rich query language. We shell out
 * to `osascript`, ask Things to emit a structured TSV payload, and parse it.
 *
 * macOS will prompt for Automation permission on first invocation. The grant
 * is per source binary → per target app (Things3), revocable in
 * System Settings → Privacy & Security → Automation.
 */

import { spawn } from "node:child_process";

import { DeadlineError, markWrite, oneAtATime, stepTimeout } from "./deadline.js";
import { READ_TIMEOUT_ADVICE } from "./errors.js";
import { logLine } from "./log.js";

export class AppleScriptError extends Error {
  constructor(message: string, public readonly stderr: string) {
    super(message);
    this.name = "AppleScriptError";
  }
}

/** The script was still running at its time limit, and was killed. */
export class AppleScriptTimeoutError extends AppleScriptError {
  constructor(readonly seconds: number, stderr: string) {
    super(
      `osascript did not finish within ${seconds} s; Things may be busy or waiting on a ` +
        "permission prompt (System Settings > Privacy & Security > Automation)",
      stderr,
    );
    this.name = "AppleScriptTimeoutError";
  }
}

/** macOS refused the Apple event, so Things never received it. */
export function isNotPermitted(err: unknown): boolean {
  return err instanceof AppleScriptError && err.stderr.includes("(-1743)");
}

/** Longer than any healthy read; shorter than the relay's 60 s request timeout. */
export const SCRIPT_TIMEOUT_MS = 45_000;

/**
 * First line of osascript's error output, trimmed and capped. osascript
 * reports both compile errors ("123:130: syntax error: ...") and runtime
 * errors ("execution error: ... (-1728)") on one line; the number at the end
 * is what makes the failure diagnosable.
 */
export function summarizeStderr(stderr: string, max = 300): string {
  const line = stderr.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  return line.length > max ? `${line.slice(0, max)}...` : line;
}

export interface RunScriptOptions {
  timeoutMs?: number;
  /** For tests: the executable to run instead of osascript. */
  command?: string;
  /** The script changes Things, so its outcome is unknown if it fails. */
  write?: boolean;
}

/** Stands in for osascript in tests, so none of them talks to Things. */
type ScriptExec = (script: string) => Promise<string>;
let scriptExec: ScriptExec | undefined;

export function setScriptExecForTests(exec: ScriptExec | undefined): void {
  scriptExec = exec;
}

export async function runScript(script: string, opts: RunScriptOptions = {}): Promise<string> {
  const timeoutMs = stepTimeout(opts.timeoutMs ?? SCRIPT_TIMEOUT_MS);
  if (opts.write) markWrite();
  if (scriptExec && !opts.command) return scriptExec(script);
  return new Promise((resolve, reject) => {
    const proc = spawn(opts.command ?? "osascript", ["-e", script]);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, timeoutMs);
    proc.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    proc.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new AppleScriptTimeoutError(Math.ceil(timeoutMs / 1000), stderr));
      } else if (code === 0) {
        resolve(stdout);
      } else {
        const detail = summarizeStderr(stderr);
        reject(new AppleScriptError(`osascript exited ${code}${detail ? `: ${detail}` : ""}`, stderr));
      }
    });
  });
}

/**
 * Things answers Apple events one at a time, so two reads at once only make
 * each other slower, until both run out of time. Reads that walk a list or
 * the whole library take turns instead; waiting counts against the call's
 * budget. The short checks around a write do not queue: they must not wait
 * behind a long read.
 */
const takeReadTurn = oneAtATime();

/** Run a read-only script in its turn. */
export async function runRead(script: string, opts: Omit<RunScriptOptions, "write"> = {}): Promise<string> {
  let release: () => void;
  try {
    release = await takeReadTurn();
  } catch (err) {
    if (!(err instanceof DeadlineError)) throw err;
    throw new Error(`Things was still busy with an earlier read, so this one never started. ${READ_TIMEOUT_ADVICE}`);
  }
  try {
    return await runScript(script, opts);
  } catch (err) {
    if (!(err instanceof AppleScriptTimeoutError)) throw err;
    throw new Error(`Things did not answer within ${err.seconds} s. ${READ_TIMEOUT_ADVICE}`);
  } finally {
    release();
  }
}

// ----------------------- shared serialization ------------------------------
//
// Rows are TSV (tab-separated). Multiple rows joined by ROW_SEP (a Unicode
// RECORD SEPARATOR character that will never appear in user content).
//
// Notes sections (which can contain newlines, tabs, and any other text) use
// a sentinel boundary instead: anything after `NOTES_BEGIN<sentinel>NOTES_END`
// is the literal notes string. This avoids escaping headaches.

export const TSV_SEP = "\t";
export const ROW_SEP = "␞"; // RECORD SEPARATOR
export const NOTES_BEGIN = "␃NOTES_BEGIN␃"; // ETX marker
export const NOTES_END = "␄NOTES_END␄";     // EOT marker

/**
 * AppleScript helpers shared across queries. Prepended to each script.
 *
 * `isoDate` returns yyyy-mm-dd. `isoDateTime` returns yyyy-mm-ddTHH:MM
 * when the time component is non-zero; otherwise it falls back to date-only
 * so the caller can tell "scheduled but not reminded" apart from "reminder
 * set."
 *
 * The handlers sit outside any `tell application "Things3"` block, so they
 * need `using terms from` to compile Things' own terms (`due date`,
 * `activation date`, `tag names`, `status`, `area`, `project`). Without it,
 * every script that uses `todoRow` fails before it runs, with osascript
 * exiting 1.
 */
export const AS_HELPERS = `
using terms from application "Things3"

on safeStr(v)
  try
    if v is missing value then return ""
    return v as string
  on error
    return ""
  end try
end safeStr

-- A tab or a record separator inside a title or a note would shift the
-- columns of the row, so both become spaces.
on clean(v)
  set s to my safeStr(v)
  set oldDelimiters to AppleScript's text item delimiters
  set AppleScript's text item delimiters to {tab, "␞"}
  set parts to text items of s
  set AppleScript's text item delimiters to " "
  set s to parts as string
  set AppleScript's text item delimiters to oldDelimiters
  return s
end clean

on zpad(n)
  set s to n as string
  if (count of s) is 1 then return "0" & s
  return s
end zpad

on isoDate(d)
  try
    if d is missing value then return ""
    set y to year of d as string
    set m to my zpad(month of d as integer)
    set dd to my zpad(day of d as integer)
    return y & "-" & m & "-" & dd
  on error
    return ""
  end try
end isoDate

on isoDateTime(d)
  try
    if d is missing value then return ""
    set y to year of d as string
    set m to my zpad(month of d as integer)
    set dd to my zpad(day of d as integer)
    set hh to (hours of d) as integer
    set mm to (minutes of d) as integer
    if hh is 0 and mm is 0 then
      return y & "-" & m & "-" & dd
    end if
    return y & "-" & m & "-" & dd & "T" & my zpad(hh) & ":" & my zpad(mm)
  on error
    return ""
  end try
end isoDateTime

on todoRow(t)
  set theStatus to (status of t) as string
  set theTags to ""
  try
    set theTags to my clean(tag names of t)
  end try
  set theArea to ""
  try
    set theArea to my clean(name of area of t)
  end try
  set theProject to ""
  try
    set theProject to my clean(name of project of t)
  end try
  return (id of t as string) & "${TSV_SEP}" & ¬
    my clean(name of t) & "${TSV_SEP}" & ¬
    theStatus & "${TSV_SEP}" & ¬
    my clean(notes of t) & "${TSV_SEP}" & ¬
    theTags & "${TSV_SEP}" & ¬
    theArea & "${TSV_SEP}" & ¬
    theProject & "${TSV_SEP}" & ¬
    my isoDate(due date of t) & "${TSV_SEP}" & ¬
    my isoDateTime(activation date of t) & "${TSV_SEP}" & ¬
    my isoDate(modification date of t) & "${TSV_SEP}" & ¬
    my isoDate(creation date of t)
end todoRow

end using terms from
`;

// ----------------------- types ---------------------------------------------

export interface TodoSummary {
  id: string;
  name: string;
  status: "open" | "completed" | "canceled";
  notes: string;
  tags: string[];
  area: string | null;
  project: string | null;
  dueDate: string | null;        // yyyy-mm-dd
  activationDate: string | null; // yyyy-mm-dd OR yyyy-mm-ddTHH:MM when a reminder time is set
  modificationDate: string | null;
  creationDate: string | null;
}

export interface AreaInfo {
  id: string;
  name: string;
}

export interface ProjectInfo {
  id: string;
  name: string;
  area: string | null;
  status: "open" | "completed" | "canceled";
  headings: string[];
  todoCount: number;
}

export interface ProjectDetail extends ProjectInfo {
  notes: string;
  dueDate: string | null;
  activationDate: string | null;
  tags: string[];
}

// ----------------------- to-do queries -------------------------------------

/** A window into a list: only these rows are read from Things. */
export interface Page {
  offset: number;
  limit: number;
}

export const DEFAULT_PAGE: Page = { offset: 0, limit: 100 };

export interface TodoPage {
  /** Matching to-dos in the whole list, not only in this window. */
  total: number;
  items: TodoSummary[];
}

/** Printed by a script when the area, tag or project it names does not exist. */
export const MISSING = "␂MISSING␂";

/**
 * Lookup errors that say nothing about whether the item exists: no permission
 * (-1743), Things not running (-600, -609) or not answering (-1712). They are
 * re-raised instead of being read as "not found".
 */
export const RAISE_UNLESS_MISSING = `on error errText number errNum
    if errNum is in {-1743, -600, -609, -1712} then error errText number errNum`;

/**
 * Serializes the to-dos of `items` that fall in the page, counting all of
 * them in `total`. Used inside a Things block.
 *
 * The list goes into a variable first, and that matters. Looping over
 * `to dos of list ...` directly leaves `t` as "item 5 of to dos of list ...",
 * so Things works out the whole list again for each of the eleven properties
 * of each row, and a list that changes meanwhile puts the fields of two
 * to-dos in one row. This way the list is read once, and `t` is a to-do by id.
 */
function pageLoop(items: string, page: Page, skipProjects: boolean): string {
  const first = Math.floor(page.offset);
  const last = first + Math.floor(page.limit);
  const body = `if total is greater than or equal to ${first} and total is less than ${last} then set end of rows to my todoRow(t)
      set total to total + 1`;
  return `set theTodos to ${items}
  repeat with i from 1 to count of theTodos
    set t to item i of theTodos
    ${skipProjects ? `if class of t is not project then\n      ${body}\n    end if` : body}
  end repeat`;
}

const PAGE_RESULT = `set AppleScript's text item delimiters to "${ROW_SEP}"
  return (total as string) & "${ROW_SEP}" & (rows as string)`;

/**
 * Turns one `properties` record into the same row as todoRow. Kept out of
 * AS_HELPERS so that nothing in it can break the script that reads item by
 * item, which is what runs when this one fails.
 *
 * The record holds the area and the project as references, so their names cost
 * one more event each, for the to-dos that have them. Things can list the tags
 * of a record in another order than `tag names`, so several are asked for by id.
 */
const BULK_HELPERS = `
using terms from application "Things3"

on nameOf(x)
  if x is missing value then return ""
  try
    return my clean(name of x)
  end try
  return ""
end nameOf

on recordRow(r)
  set theId to (id of r) as string
  set theTags to my clean(tag names of r)
  if theTags contains "," then
    try
      tell application "Things3" to set orderedTags to tag names of to do id theId
      set theTags to my clean(orderedTags)
    end try
  end if
  set theArea to area of r
  set theProject to project of r
  return theId & "${TSV_SEP}" & ¬
    my clean(name of r) & "${TSV_SEP}" & ¬
    ((status of r) as string) & "${TSV_SEP}" & ¬
    my clean(notes of r) & "${TSV_SEP}" & ¬
    theTags & "${TSV_SEP}" & ¬
    my nameOf(theArea) & "${TSV_SEP}" & ¬
    my nameOf(theProject) & "${TSV_SEP}" & ¬
    my isoDate(due date of r) & "${TSV_SEP}" & ¬
    my isoDateTime(activation date of r) & "${TSV_SEP}" & ¬
    my isoDate(modification date of r) & "${TSV_SEP}" & ¬
    my isoDate(creation date of r)
end recordRow

end using terms from
`;

/**
 * Serializes the same page as pageLoop, with one event for all the to-dos in
 * it. Each record holds every field of one to-do, so fields cannot come from
 * two of them. A count that does not match (the list changed in between, or
 * Things left an item out) is an error, and the caller reads item by item.
 */
function bulkPage(items: string, page: Page): string {
  const first = Math.floor(page.offset);
  const last = first + Math.floor(page.limit);
  const whole = `set theProps to properties of ${items}`;
  const window = `set theProps to properties of (to dos ${first + 1} thru lastWanted${items.slice("to dos".length)})`;
  return `set total to count of ${items}
  set lastWanted to ${last}
  if total is less than lastWanted then set lastWanted to total
  if lastWanted is greater than ${first} then
    ${first === 0 ? `if lastWanted is total then
      ${whole}
    else
      ${window}
    end if` : window}
    if (count of theProps) is not (lastWanted - ${first}) then error "the list changed while it was read" number 1001
    repeat with i from 1 to count of theProps
      set r to item i of theProps
      set end of rows to my recordRow(r)
    end repeat
  end if`;
}

/** Not worth a second script: no permission, Things not running or not answering. */
const UNREACHABLE = ["(-1743)", "(-600)", "(-609)", "(-1712)"];

/**
 * Run the bulk script, and if Things or AppleScript refuses it, the one that
 * reads item by item. A timeout is not retried: Things is busy, and the slower
 * script would be too late as well.
 */
async function readPage(bulk: string, itemByItem: string): Promise<string> {
  try {
    return await runRead(bulk);
  } catch (err) {
    if (!(err instanceof AppleScriptError)) throw err; // a timeout, or osascript did not start
    if (UNREACHABLE.some((code) => err.stderr.includes(code))) throw err;
    // The number only: the message can quote a to-do.
    const code = /\((-?\d+)\)\s*$/.exec(summarizeStderr(err.stderr, Infinity))?.[1] ?? "no number";
    logLine(`things-mcp: reading a list in one go failed (${code}); reading it item by item`);
    return runRead(itemByItem);
  }
}

/**
 * Returns to-dos from a built-in list ("Inbox", "Today", "Anytime",
 * "Upcoming", "Someday", "Logbook", "Tomorrow").
 */
export async function getTodos(listName: string, page: Page = DEFAULT_PAGE): Promise<TodoPage> {
  const raw = await readPage(todoListBulkScript(listName, page), todoListScript(listName, page));
  return parseTodoPage(raw, `list ${listName}`);
}

/** The script getTodos tries first. */
export function todoListBulkScript(listName: string, page: Page = DEFAULT_PAGE): string {
  return `${AS_HELPERS}${BULK_HELPERS}
tell application "Things3"
  set rows to {}
  ${bulkPage(`to dos of list "${escapeAppleScript(listName)}"`, page)}
  ${PAGE_RESULT}
end tell
`;
}

/** The script getTodos falls back to: one event per property per to-do. */
export function todoListScript(listName: string, page: Page = DEFAULT_PAGE): string {
  return `${AS_HELPERS}
tell application "Things3"
  set rows to {}
  set total to 0
  ${pageLoop(`to dos of list "${escapeAppleScript(listName)}"`, page, false)}
  ${PAGE_RESULT}
end tell
`;
}

/**
 * Returns to-dos under a specific project. Identifier can be a project ID
 * (preferred — unique) or a project name (uses first match).
 */
export async function getTodosForProject(
  identifier: { id: string } | { name: string },
  page: Page = DEFAULT_PAGE,
): Promise<TodoPage> {
  const raw = await readPage(projectTodosScript(identifier, page, true), projectTodosScript(identifier, page));
  return parseTodoPage(raw, describeRef("Project", identifier));
}

export function projectTodosScript(
  identifier: { id: string } | { name: string },
  page: Page = DEFAULT_PAGE,
  bulk = false,
): string {
  const lookup = "id" in identifier
    ? `project id "${escapeAppleScript(identifier.id)}"`
    : `first project whose name is "${escapeAppleScript(identifier.name)}"`;
  return `${AS_HELPERS}${bulk ? BULK_HELPERS : ""}
tell application "Things3"
  try
    set p to ${lookup}
    get name of p
  ${RAISE_UNLESS_MISSING}
    return "${MISSING}"
  end try
  set rows to {}
  set total to 0
  ${bulk ? bulkPage("to dos of p", page) : pageLoop("to dos of p", page, false)}
  ${PAGE_RESULT}
end tell
`;
}

/**
 * Returns the to-dos directly in an area, from every list (Anytime, Upcoming,
 * Someday), without the projects in it. By id reads exactly one area. By
 * name reads every area with that name, because Things allows repeats.
 *
 * Asking the area itself is one query; filtering the whole Anytime list by
 * area name, as list_todos used to, reads every open to-do first and can run
 * past the script timeout on a large Things library.
 */
export async function getTodosForArea(
  identifier: { id: string } | { name: string },
  page: Page = DEFAULT_PAGE,
): Promise<TodoPage> {
  return parseTodoPage(await runRead(areaTodosScript(identifier, page)), describeRef("Area", identifier));
}

export function areaTodosScript(identifier: { id: string } | { name: string }, page: Page = DEFAULT_PAGE): string {
  const lookup = "id" in identifier
    ? `set theAreas to {area id "${escapeAppleScript(identifier.id)}"}
    get name of item 1 of theAreas`
    : `set theAreas to (every area whose name is "${escapeAppleScript(identifier.name)}")`;
  return `${AS_HELPERS}
tell application "Things3"
  try
    ${lookup}
  ${RAISE_UNLESS_MISSING}
    return "${MISSING}"
  end try
  if (count of theAreas) is 0 then return "${MISSING}"
  set rows to {}
  set total to 0
  repeat with a in theAreas
    ${pageLoop("to dos of a", page, true)}
  end repeat
  ${PAGE_RESULT}
end tell
`;
}

/** Returns the to-dos that carry a tag, from every list, without projects. */
export async function getTodosForTag(name: string, page: Page = DEFAULT_PAGE): Promise<TodoPage> {
  return parseTodoPage(await runRead(tagTodosScript(name, page)), describeRef("Tag", { name }));
}

export function tagTodosScript(name: string, page: Page = DEFAULT_PAGE): string {
  return `${AS_HELPERS}
tell application "Things3"
  try
    set theTag to tag "${escapeAppleScript(name)}"
    get name of theTag
  ${RAISE_UNLESS_MISSING}
    return "${MISSING}"
  end try
  set rows to {}
  set total to 0
  ${pageLoop("to dos of theTag", page, true)}
  ${PAGE_RESULT}
end tell
`;
}

function describeRef(kind: string, identifier: { id: string } | { name: string }): string {
  return "id" in identifier ? `${kind} not found: id ${identifier.id}` : `${kind} not found: name "${identifier.name}"`;
}

export function parseTodoPage(raw: string, notFound: string): TodoPage {
  const text = raw.trim();
  if (text === MISSING) throw new Error(notFound);
  const cut = text.indexOf(ROW_SEP);
  const total = parseInt(cut < 0 ? text : text.slice(0, cut), 10) || 0;
  return { total, items: cut < 0 ? [] : parseTodoTsv(text.slice(cut + ROW_SEP.length)) };
}

// ----------------------- write checks --------------------------------------

export type WritableKind = "to do" | "project";

export interface ItemRef {
  id: string;
  /** null when no to-do or project has this id. */
  kind: WritableKind | null;
  name: string;
}

export function itemRefsScript(ids: string[]): string {
  const idList = ids.map((id) => `"${escapeAppleScript(id)}"`).join(", ");
  return `${AS_HELPERS}
tell application "Things3"
  set rows to {}
  repeat with idRef in {${idList}}
    set theId to idRef as string
    try
      set x to to do id theId
      set theKind to "to do"
      if class of x is project then set theKind to "project"
      set end of rows to theId & "${TSV_SEP}" & theKind & "${TSV_SEP}" & my clean(name of x)
    ${RAISE_UNLESS_MISSING}
      set end of rows to theId & "${TSV_SEP}missing${TSV_SEP}"
    end try
  end repeat
  set AppleScript's text item delimiters to "${ROW_SEP}"
  return rows as string
end tell
`;
}

/** What each id is, in the order given. */
export async function getItemRefs(ids: string[]): Promise<ItemRef[]> {
  const raw = (await runScript(itemRefsScript(ids))).replace(/[\r\n]+$/, "");
  if (!raw) return [];
  return raw.split(ROW_SEP).map((row) => {
    const [id, kind, name] = row.split(TSV_SEP);
    return { id: id ?? "", kind: kind === "to do" || kind === "project" ? kind : null, name: name ?? "" };
  });
}

/**
 * An item's name exactly as Things stores it. Rows clean tabs out of names,
 * so a title search needs this instead; the name is the whole output.
 */
export function itemNameScript(kind: WritableKind, id: string): string {
  return `tell application "Things3"
  return name of ${kind} id "${escapeAppleScript(id)}"
end tell
`;
}

export async function getItemName(kind: WritableKind, id: string): Promise<string> {
  return (await runScript(itemNameScript(kind, id))).replace(/\n$/, "");
}

export function idsByTitleScript(kind: WritableKind, titles: string[]): string {
  const titleList = titles.map((t) => `"${escapeAppleScript(t)}"`).join(", ");
  const collect = kind === "to do"
    ? `if class of x is not project then set end of ids to id of x as string`
    : `set end of ids to id of x as string`;
  return `tell application "Things3"
  set rows to {}
  repeat with titleRef in {${titleList}}
    set theTitle to titleRef as string
    set ids to {}
    repeat with x in (every ${kind} whose name is theTitle)
      ${collect}
    end repeat
    set AppleScript's text item delimiters to "${TSV_SEP}"
    set end of rows to "ids${TSV_SEP}" & (ids as string)
  end repeat
  set AppleScript's text item delimiters to "${ROW_SEP}"
  return rows as string
end tell
`;
}

/** For each title, the ids of every item of that kind with exactly it. */
export async function getIdsByTitle(kind: WritableKind, titles: string[]): Promise<string[][]> {
  const rows = (await runScript(idsByTitleScript(kind, titles))).replace(/[\r\n]+$/, "").split(ROW_SEP);
  return titles.map((_, i) => (rows[i] ?? "").split(TSV_SEP).slice(1).filter(Boolean));
}

export interface TodoDetail extends TodoSummary {
  completionDate: string | null;
  cancellationDate: string | null;
}

/**
 * Full detail for one to-do by id, notes included. Returns null when no
 * to-do has that id, or the id is a project's (use getProjectDetail).
 */
export async function getTodoDetail(id: string): Promise<TodoDetail | null> {
  return parseTodoDetail(await runRead(todoDetailScript(id)));
}

export function todoDetailScript(id: string): string {
  return `${AS_HELPERS}
tell application "Things3"
  try
    set t to to do id "${escapeAppleScript(id)}"
    set k to class of t
  on error
    return ""
  end try
  if k is project then return ""
  set theTags to ""
  try
    set theTags to my clean(tag names of t)
  end try
  set theArea to ""
  try
    set theArea to my clean(name of area of t)
  end try
  set theProject to ""
  try
    set theProject to my clean(name of project of t)
  end try
  set doneAt to ""
  try
    set doneAt to my isoDateTime(completion date of t)
  end try
  set canceledAt to ""
  try
    set canceledAt to my isoDateTime(cancellation date of t)
  end try
  set meta to (id of t as string) & "${TSV_SEP}" & ¬
    my clean(name of t) & "${TSV_SEP}" & ¬
    ((status of t) as string) & "${TSV_SEP}" & ¬
    theTags & "${TSV_SEP}" & ¬
    theArea & "${TSV_SEP}" & ¬
    theProject & "${TSV_SEP}" & ¬
    my isoDate(due date of t) & "${TSV_SEP}" & ¬
    my isoDateTime(activation date of t) & "${TSV_SEP}" & ¬
    my isoDate(modification date of t) & "${TSV_SEP}" & ¬
    my isoDate(creation date of t) & "${TSV_SEP}" & ¬
    doneAt & "${TSV_SEP}" & ¬
    canceledAt
  return meta & "${NOTES_BEGIN}" & my safeStr(notes of t) & "${NOTES_END}"
end tell
`;
}

export function parseTodoDetail(raw: string): TodoDetail | null {
  const text = raw.replace(/\s+$/, "");
  if (!text) return null;
  const beginIdx = text.indexOf(NOTES_BEGIN);
  const endIdx = text.lastIndexOf(NOTES_END);
  if (beginIdx < 0 || endIdx < beginIdx) return null;
  const cells = text.slice(0, beginIdx).split(TSV_SEP);
  const notes = text.slice(beginIdx + NOTES_BEGIN.length, endIdx);
  const [id, name, status, tags, area, project, due, activation, modified, created, done, canceled] = cells;
  const orNull = (v: string | undefined): string | null => (v && v.length > 0 ? v : null);
  return {
    id: (id ?? "").trim(),
    name: name ?? "",
    status: parseStatus(status ?? ""),
    notes,
    tags: (tags ?? "").split(",").map((t) => t.trim()).filter(Boolean),
    area: orNull(area),
    project: orNull(project),
    dueDate: orNull(due),
    activationDate: orNull(activation),
    modificationDate: orNull(modified),
    creationDate: orNull(created),
    completionDate: orNull(done),
    cancellationDate: orNull(canceled),
  };
}

/**
 * The script behind `getTodosByDeadlineWindow`. It never uses a `whose` clause
 * on `due date`: Things evaluates that comparison on every to-do, and one with
 * no deadline fails it with "Can't make missing value into type date" (-1700).
 * Things' AppleScript reference documents no `whose` clauses, only iterating a
 * list's `to dos`, so the script reads each list once (see pageLoop on why),
 * walks it and skips a to-do whose deadline is unset or unreadable.
 * `current date` runs outside the Things block. Upcoming and Someday hold
 * to-dos that Anytime leaves out; a to-do in more than one list is listed once.
 */
export function deadlineWindowScript(daysAhead: number): string {
  return `${AS_HELPERS}
set cutoff to (current date) + ${Math.floor(daysAhead)} * days
set seen to {}
set rows to {}
tell application "Things3"
  repeat with listRef in {"Inbox", "Anytime", "Upcoming", "Someday"}
    set theTodos to to dos of list (listRef as string)
    repeat with i from 1 to count of theTodos
      set t to item i of theTodos
      set d to missing value
      try
        set d to due date of t
      end try
      if d is not missing value then
        if d is less than or equal to cutoff then
          set tid to id of t as string
          if seen does not contain tid then
            set end of seen to tid
            set end of rows to my todoRow(t)
          end if
        end if
      end if
    end repeat
  end repeat
end tell
set AppleScript's text item delimiters to "${ROW_SEP}"
return rows as string
`;
}

/**
 * Returns to-dos with a due date set within the next `daysAhead` days,
 * sorted by due date ascending.
 */
export async function getTodosByDeadlineWindow(daysAhead: number): Promise<TodoSummary[]> {
  if (!Number.isFinite(daysAhead) || daysAhead < 0) {
    throw new Error(`daysAhead must be a non-negative number, got ${daysAhead}`);
  }
  const raw = await runRead(deadlineWindowScript(daysAhead));
  const todos = parseTodoTsv(raw);
  // Sort ascending by dueDate (lexicographic works for yyyy-mm-dd).
  return todos.sort((a, b) => (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999"));
}

/** The lists find_todos reads: every list an open to-do can be in. */
export const OPEN_LISTS = ["Inbox", "Today", "Upcoming", "Anytime", "Someday"] as const;

/**
 * Case-insensitive substring search over the name and notes of every open
 * to-do (AppleScript's `contains` ignores case). Matching happens in the
 * script, so only the matches are serialized. Stops at `max`.
 */
export async function searchTodos(query: string, max: number = 50): Promise<TodoSummary[]> {
  return parseTodoTsv(await runRead(searchTodosScript(query, max)));
}

export function searchTodosScript(query: string, max: number): string {
  return `${AS_HELPERS}
tell application "Things3"
  set q to "${escapeAppleScript(query)}"
  set seen to {}
  set rows to {}
  repeat with listRef in {${OPEN_LISTS.map((l) => `"${l}"`).join(", ")}}
    set theTodos to to dos of list (listRef as string)
    repeat with i from 1 to count of theTodos
      set t to item i of theTodos
      if (count of rows) is greater than or equal to ${Math.floor(max)} then exit repeat
      if ((name of t) contains q) or ((notes of t) contains q) then
        set tid to id of t as string
        if seen does not contain tid then
          set end of seen to tid
          set end of rows to my todoRow(t)
        end if
      end if
    end repeat
  end repeat
  set AppleScript's text item delimiters to "${ROW_SEP}"
  return rows as string
end tell
`;
}

// ----------------------- areas ---------------------------------------------

export async function getAreaNames(): Promise<string[]> {
  const script = `
tell application "Things3"
  set names to {}
  repeat with a in areas
    set end of names to (name of a as string)
  end repeat
  set AppleScript's text item delimiters to "${ROW_SEP}"
  return names as string
end tell
`;
  const raw = (await runRead(script)).trim();
  if (!raw) return [];
  return raw.split(ROW_SEP).map((s) => s.trim()).filter(Boolean);
}

export async function getAreas(): Promise<AreaInfo[]> {
  const script = `
tell application "Things3"
  set rows to {}
  repeat with a in areas
    set end of rows to (id of a as string) & "${TSV_SEP}" & (name of a as string)
  end repeat
  set AppleScript's text item delimiters to "${ROW_SEP}"
  return rows as string
end tell
`;
  const raw = (await runRead(script)).trim();
  if (!raw) return [];
  return raw.split(ROW_SEP).map((row) => {
    const [id, name] = row.split(TSV_SEP);
    return { id: (id ?? "").trim(), name: name ?? "" };
  });
}

// ----------------------- projects ------------------------------------------

export async function getProjects(areaName?: string): Promise<ProjectInfo[]> {
  const script = `
tell application "Things3"
  set rows to {}
  repeat with p in projects
    set theArea to ""
    try
      set theArea to (name of area of p as string)
    end try
    set theStatus to (status of p) as string
    set headingNames to ""
    try
      set hs to {}
      repeat with h in headings of p
        set end of hs to (name of h as string)
      end repeat
      set AppleScript's text item delimiters to "|"
      set headingNames to hs as string
      set AppleScript's text item delimiters to ""
    end try
    set todoCount to (count of to dos of p) as string
    set end of rows to (id of p as string) & "${TSV_SEP}" & ¬
      (name of p as string) & "${TSV_SEP}" & ¬
      theArea & "${TSV_SEP}" & ¬
      theStatus & "${TSV_SEP}" & ¬
      headingNames & "${TSV_SEP}" & ¬
      todoCount
  end repeat
  set AppleScript's text item delimiters to "${ROW_SEP}"
  return rows as string
end tell
`;
  const raw = (await runRead(script)).trim();
  if (!raw) return [];
  const all: ProjectInfo[] = raw.split(ROW_SEP).map((row) => {
    const cells = row.split(TSV_SEP);
    const [id, name, area, status, headingsRaw, count] = cells;
    return {
      id: (id ?? "").trim(),
      name: name ?? "",
      area: area && area.length > 0 ? area : null,
      status: parseStatus(status ?? ""),
      headings: (headingsRaw ?? "").split("|").map((s) => s.trim()).filter(Boolean),
      todoCount: parseInt(count ?? "0", 10) || 0,
    };
  });
  if (areaName) return all.filter((p) => p.area === areaName);
  return all;
}

/**
 * Returns full detail for a single project, including its notes. Identifier
 * can be ID (preferred) or name.
 *
 * The notes are emitted between sentinel markers so multi-line / tab-containing
 * notes don't break TSV parsing. Returns null if the project doesn't exist.
 */
export async function getProjectDetail(
  identifier: { id: string } | { name: string },
): Promise<ProjectDetail | null> {
  const lookup = "id" in identifier
    ? `project id "${escapeAppleScript(identifier.id)}"`
    : `first project whose name is "${escapeAppleScript(identifier.name)}"`;
  const script = `${AS_HELPERS}
tell application "Things3"
  try
    set p to ${lookup}
  on error
    return ""
  end try
  set theArea to ""
  try
    set theArea to (name of area of p as string)
  end try
  set theStatus to (status of p) as string
  set headingNames to ""
  try
    set hs to {}
    repeat with h in headings of p
      set end of hs to (name of h as string)
    end repeat
    set AppleScript's text item delimiters to "|"
    set headingNames to hs as string
    set AppleScript's text item delimiters to ""
  end try
  set todoCount to (count of to dos of p) as string
  set theTags to ""
  try
    set theTags to my safeStr(tag names of p)
  end try
  set meta to (id of p as string) & "${TSV_SEP}" & ¬
    my clean(name of p) & "${TSV_SEP}" & ¬
    my clean(theArea) & "${TSV_SEP}" & ¬
    theStatus & "${TSV_SEP}" & ¬
    headingNames & "${TSV_SEP}" & ¬
    todoCount & "${TSV_SEP}" & ¬
    my isoDate(due date of p) & "${TSV_SEP}" & ¬
    my isoDateTime(activation date of p) & "${TSV_SEP}" & ¬
    theTags
  set theNotes to my safeStr(notes of p)
  return meta & "${NOTES_BEGIN}" & theNotes & "${NOTES_END}"
end tell
`;
  const raw = (await runRead(script)).trim();
  if (!raw) return null;

  // Split meta from notes via sentinel.
  const beginIdx = raw.indexOf(NOTES_BEGIN);
  const endIdx = raw.lastIndexOf(NOTES_END);
  if (beginIdx < 0 || endIdx < 0 || endIdx < beginIdx) return null;

  const meta = raw.slice(0, beginIdx);
  const notes = raw.slice(beginIdx + NOTES_BEGIN.length, endIdx);
  const cells = meta.split(TSV_SEP);
  const [id, name, area, status, headingsRaw, count, dueDate, activationDate, tagsRaw] = cells;

  return {
    id: (id ?? "").trim(),
    name: name ?? "",
    area: area && area.length > 0 ? area : null,
    status: parseStatus(status ?? ""),
    headings: (headingsRaw ?? "").split("|").map((s) => s.trim()).filter(Boolean),
    todoCount: parseInt(count ?? "0", 10) || 0,
    notes,
    dueDate: dueDate && dueDate.length > 0 ? dueDate : null,
    activationDate: activationDate && activationDate.length > 0 ? activationDate : null,
    tags: (tagsRaw ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  };
}

// ----------------------- tags ----------------------------------------------

export async function getTagNames(): Promise<string[]> {
  const script = `
tell application "Things3"
  set names to {}
  repeat with t in tags
    set end of names to (name of t as string)
  end repeat
  set AppleScript's text item delimiters to "${ROW_SEP}"
  return names as string
end tell
`;
  const raw = (await runRead(script)).trim();
  if (!raw) return [];
  return raw.split(ROW_SEP).map((s) => s.trim()).filter(Boolean);
}

// ----------------------- parsing -------------------------------------------

export function parseTodoTsv(raw: string): TodoSummary[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const rows = trimmed.split(ROW_SEP);
  return rows.map((row) => {
    const cells = row.split(TSV_SEP);
    const [id, name, status, notes, tags, area, project, dueDate, activationDate, modificationDate, creationDate] = cells;
    return {
      id: (id ?? "").trim(),
      name: name ?? "",
      status: parseStatus(status ?? ""),
      notes: notes ?? "",
      tags: (tags ?? "").split(",").map((s) => s.trim()).filter(Boolean),
      area: area && area.length > 0 ? area : null,
      project: project && project.length > 0 ? project : null,
      dueDate: dueDate && dueDate.length > 0 ? dueDate : null,
      activationDate: activationDate && activationDate.length > 0 ? activationDate : null,
      modificationDate: modificationDate && modificationDate.length > 0 ? modificationDate : null,
      creationDate: creationDate && creationDate.length > 0 ? creationDate : null,
    };
  });
}

export function parseStatus(s: string): "open" | "completed" | "canceled" {
  const lower = s.toLowerCase();
  if (lower.includes("complet")) return "completed";
  if (lower.includes("cancel")) return "canceled";
  return "open";
}

export function escapeAppleScript(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
