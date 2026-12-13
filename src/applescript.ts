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

export class AppleScriptError extends Error {
  constructor(message: string, public readonly stderr: string) {
    super(message);
    this.name = "AppleScriptError";
  }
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
}

export async function runScript(script: string, opts: RunScriptOptions = {}): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? SCRIPT_TIMEOUT_MS;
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
        reject(new AppleScriptError(
          `osascript did not finish within ${Math.ceil(timeoutMs / 1000)} s; Things may be busy or waiting on a ` +
            "permission prompt (System Settings > Privacy & Security > Automation)",
          stderr,
        ));
      } else if (code === 0) {
        resolve(stdout);
      } else {
        const detail = summarizeStderr(stderr);
        reject(new AppleScriptError(`osascript exited ${code}${detail ? `: ${detail}` : ""}`, stderr));
      }
    });
  });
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
    set theTags to my safeStr(tag names of t)
  end try
  set theArea to ""
  try
    set theArea to name of area of t
  end try
  set theProject to ""
  try
    set theProject to name of project of t
  end try
  return (id of t as string) & "${TSV_SEP}" & ¬
    my safeStr(name of t) & "${TSV_SEP}" & ¬
    theStatus & "${TSV_SEP}" & ¬
    my safeStr(notes of t) & "${TSV_SEP}" & ¬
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

/**
 * Returns to-dos from a built-in list ("Inbox", "Today", "Anytime",
 * "Upcoming", "Someday", "Logbook", "Tomorrow").
 */
export async function getTodos(listName: string): Promise<TodoSummary[]> {
  const raw = await runScript(todoListScript(listName));
  return parseTodoTsv(raw);
}

/** The script behind getTodos, exported so tests can check how it is built. */
export function todoListScript(listName: string): string {
  return `${AS_HELPERS}
tell application "Things3"
  set theList to list "${escapeAppleScript(listName)}"
  set theTodos to to dos of theList
  set rows to {}
  repeat with t in theTodos
    set end of rows to my todoRow(t)
  end repeat
  set AppleScript's text item delimiters to "${ROW_SEP}"
  return rows as string
end tell
`;
}

/**
 * Returns to-dos under a specific project. Identifier can be a project ID
 * (preferred — unique) or a project name (uses first match).
 */
export async function getTodosForProject(
  identifier: { id: string } | { name: string },
): Promise<TodoSummary[]> {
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
  set theTodos to to dos of p
  set rows to {}
  repeat with t in theTodos
    set end of rows to my todoRow(t)
  end repeat
  set AppleScript's text item delimiters to "${ROW_SEP}"
  return rows as string
end tell
`;
  const raw = await runScript(script);
  return parseTodoTsv(raw);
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
): Promise<TodoSummary[]> {
  return parseTodoTsv(await runScript(areaTodosScript(identifier)));
}

export function areaTodosScript(identifier: { id: string } | { name: string }): string {
  const lookup = "id" in identifier
    ? `set theAreas to {area id "${escapeAppleScript(identifier.id)}"}
    get name of item 1 of theAreas`
    : `set theAreas to (every area whose name is "${escapeAppleScript(identifier.name)}")`;
  return `${AS_HELPERS}
tell application "Things3"
  try
    ${lookup}
  on error
    return ""
  end try
  set rows to {}
  repeat with a in theAreas
    repeat with t in (to dos of a)
      if class of t is not project then set end of rows to my todoRow(t)
    end repeat
  end repeat
  set AppleScript's text item delimiters to "${ROW_SEP}"
  return rows as string
end tell
`;
}

/** Returns the to-dos that carry a tag, from every list, without projects. */
export async function getTodosForTag(name: string): Promise<TodoSummary[]> {
  return parseTodoTsv(await runScript(tagTodosScript(name)));
}

export function tagTodosScript(name: string): string {
  return `${AS_HELPERS}
tell application "Things3"
  try
    set theTag to tag "${escapeAppleScript(name)}"
    get name of theTag
  on error
    return ""
  end try
  set rows to {}
  repeat with t in (to dos of theTag)
    if class of t is not project then set end of rows to my todoRow(t)
  end repeat
  set AppleScript's text item delimiters to "${ROW_SEP}"
  return rows as string
end tell
`;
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
  return parseTodoDetail(await runScript(todoDetailScript(id)));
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
    set theTags to my safeStr(tag names of t)
  end try
  set theArea to ""
  try
    set theArea to name of area of t
  end try
  set theProject to ""
  try
    set theProject to name of project of t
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
    my safeStr(name of t) & "${TSV_SEP}" & ¬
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
 * list's `to dos`, so the script walks each list and skips a to-do whose
 * deadline is unset or unreadable. `current date` runs outside the Things
 * block. Upcoming holds scheduled to-dos that Anytime leaves out; a to-do in
 * more than one list is listed once.
 */
export function deadlineWindowScript(daysAhead: number): string {
  return `${AS_HELPERS}
set cutoff to (current date) + ${Math.floor(daysAhead)} * days
set seen to {}
set rows to {}
tell application "Things3"
  repeat with listRef in {"Inbox", "Anytime", "Upcoming"}
    repeat with t in to dos of list (listRef as string)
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
  const raw = await runScript(deadlineWindowScript(daysAhead));
  const todos = parseTodoTsv(raw);
  // Sort ascending by dueDate (lexicographic works for yyyy-mm-dd).
  return todos.sort((a, b) => (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999"));
}

/**
 * Substring search against to-do name + notes. Reads the "Anytime" list and
 * filters client-side. Capped at `max` matches.
 */
export async function searchTodos(query: string, max: number = 50): Promise<TodoSummary[]> {
  const script = `${AS_HELPERS}
tell application "Things3"
  set theTodos to to dos of list "Anytime"
  set rows to {}
  repeat with t in theTodos
    set end of rows to my todoRow(t)
  end repeat
  set AppleScript's text item delimiters to "${ROW_SEP}"
  return rows as string
end tell
`;
  const raw = await runScript(script);
  const all = parseTodoTsv(raw);
  const q = query.toLowerCase();
  return all
    .filter((t) => t.name.toLowerCase().includes(q) || t.notes.toLowerCase().includes(q))
    .slice(0, max);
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
  const raw = (await runScript(script)).trim();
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
  const raw = (await runScript(script)).trim();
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
  const raw = (await runScript(script)).trim();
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
    (name of p as string) & "${TSV_SEP}" & ¬
    theArea & "${TSV_SEP}" & ¬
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
  const raw = (await runScript(script)).trim();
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
  const raw = (await runScript(script)).trim();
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
