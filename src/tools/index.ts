/**
 * Tool registry. Maps tool name → { description, input schema, handler }.
 *
 * The wrapper `executeTool` applies policy (allow/dry-run/deny + rate limits)
 * and writes the audit row regardless of outcome.
 */

import { z, type ZodType } from "zod";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { isNotPermitted } from "../applescript.js";
import { logCall, type AuditRecord } from "../audit.js";
import { dialogConfirmer, type Confirmer } from "../confirm.js";
import { Call, DeadlineError } from "../deadline.js";
import { NothingChangedError, READ_TIMEOUT_ADVICE } from "../errors.js";
import { clearSnapshotCache } from "../snapshot.js";
import { checkAndRecordRateLimit, getToolPolicy, type Decision, type ToolPolicy } from "../policy.js";
import {
  AddProjectInput,
  AddTodoInput,
  BulkCreateInput,
  BulkReorganizeInput,
  CancelProjectInput,
  CancelTodoInput,
  CloneProjectInput,
  CompleteProjectInput,
  CompleteTodoInput,
  CreateAreaInput,
  CreateTagInput,
  DeleteAreasInput,
  DeleteProjectsInput,
  DeleteTagInput,
  DeleteTodosInput,
  FindTodosInput,
  GetProjectInput,
  GetTodoInput,
  ListAreasInput,
  ListByDeadlineInput,
  ListTodosInput,
  NoInput,
  RescheduleInput,
  SearchInput,
  ShowInput,
  UpdateAreaInput,
  UpdateProjectInput,
  UpdateTagInput,
  UpdateTodoInput,
} from "../types.js";
import { addProject, addTodo } from "./add.js";
import { bulkCreate, bulkReorganize } from "./bulk.js";
import { findTodos, getProject, getTodo, listAreas, listByDeadline, listTags, listTodos } from "./find.js";
import {
  cancelProject,
  cancelTodo,
  completeProject,
  createAreaTool,
  createTagTool,
  deleteAreas,
  deleteProjects,
  deleteTagTool,
  deleteTodos,
  describeDeleteAreas,
  describeDeleteProjects,
  describeDeleteTag,
  describeDeleteTodos,
  describeEmptyTrash,
  emptyTrashTool,
  logCompletedTool,
  updateAreaTool,
  updateTagTool,
} from "./manage.js";
import { search, show } from "./show.js";
import { getSnapshot, SnapshotInput } from "./snapshot.js";
import { cloneProject, completeTodo, reschedule, updateProject, updateTodo } from "./update.js";

export type Tier = "capture" | "reorganize" | "read" | "navigate" | "destructive";

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: ZodType;
  /**
   * Whether this tool requires the Things auth-token (reorganize and
   * destructive tools). Used to drive sensitivity hints in the MCP
   * advertisement.
   */
  requiresToken: boolean;
  /**
   * Trust tier. Destructive tools remove data Things cannot always restore;
   * their default policy is never `allow` (D-017).
   */
  tier: Tier;
  /**
   * Handler. `dryRun` is true when policy decision was "dry-run".
   */
  handler: (args: any, dryRun: boolean) => Promise<unknown>;
  /**
   * For a "confirm" decision: what the call will do, in plain words, read
   * from Things. Shown to the owner on the Mac, never logged.
   */
  describe?: (args: any) => Promise<string>;
}

export const TOOLS: ToolDef[] = [
  // ---- capture ----
  {
    name: "add_todo",
    tier: "capture",
    description:
      "Create a new to-do in Things. If `list` is omitted and `when` is omitted, goes to Inbox. " +
      "Use `titles` to create multiple at once. Returns the new ids.",
    inputSchema: AddTodoInput,
    requiresToken: false,
    handler: (a, d) => addTodo(a, d),
  },
  {
    name: "add_project",
    tier: "capture",
    description: "Create a new project in Things, optionally inside an Area, with initial to-dos. Returns its id.",
    inputSchema: AddProjectInput,
    requiresToken: false,
    handler: (a, d) => addProject(a, d),
  },
  {
    name: "bulk_create",
    tier: "capture",
    description:
      "Bulk-create projects, headings, to-dos, and checklist items in one call using the Things JSON spec. " +
      "Create operations only; use bulk_reorganize for updates.",
    inputSchema: BulkCreateInput,
    requiresToken: false,
    handler: (a, d) => bulkCreate(a, d),
  },

  // ---- reorganize (token required) ----
  {
    name: "update_todo",
    tier: "reorganize",
    description:
      "Modify an existing to-do by ID. Include only fields you want to change; pass '' to clear a field.",
    inputSchema: UpdateTodoInput,
    requiresToken: true,
    handler: (a, d) => updateTodo(a, d),
  },
  {
    name: "update_project",
    tier: "reorganize",
    description: "Modify an existing project by ID.",
    inputSchema: UpdateProjectInput,
    requiresToken: true,
    handler: (a, d) => updateProject(a, d),
  },
  {
    name: "complete_todo",
    tier: "reorganize",
    description: "Mark a to-do complete.",
    inputSchema: CompleteTodoInput,
    requiresToken: true,
    handler: (a, d) => completeTodo(a, d),
  },
  {
    name: "reschedule",
    tier: "reorganize",
    description: "Change the `when` of an existing to-do. Pass '' to clear.",
    inputSchema: RescheduleInput,
    requiresToken: true,
    handler: (a, d) => reschedule(a, d),
  },
  {
    name: "bulk_reorganize",
    tier: "reorganize",
    description:
      "Bulk-update up to 50 to-dos and projects using the Things JSON spec. Auth-token is injected " +
      "automatically. Each item is {type, operation: 'update', id, attributes}; unknown fields are refused.",
    inputSchema: BulkReorganizeInput,
    requiresToken: true,
    handler: (a, d) => bulkReorganize(a, d),
  },

  // ---- read ----
  {
    name: "list_todos",
    tier: "read",
    description:
      "Read to-dos from a source list. `from` accepts: " +
      "'inbox', 'today' (includes This Evening), 'anytime', 'upcoming', 'someday', 'logbook', " +
      "'trash', 'area' (id or name), 'tag' (name), 'project' (id or name). " +
      "Each to-do includes its activation datetime — when a reminder time is set, the activationDate field " +
      "is yyyy-mm-ddTHH:MM; otherwise date-only. Returns a page: `limit` (default 100) and `offset`; " +
      "when `nextOffset` is in the result there is more.",
    inputSchema: ListTodosInput,
    requiresToken: false,
    handler: (a) => listTodos(a),
  },
  {
    name: "find_todos",
    tier: "read",
    description:
      "Substring search across the names and notes of open to-dos in every list (Inbox, Today, Upcoming, " +
      "Anytime, Someday). Returns up to `max` (default 50).",
    inputSchema: FindTodosInput,
    requiresToken: false,
    handler: (a) => findTodos(a),
  },
  {
    name: "get_project",
    tier: "read",
    description:
      "Return full detail for a single project: id, name, area, status, headings, todo count, due date, " +
      "activation date, tags, AND the project's notes body. Use this for context-loading big initiatives, " +
      "or anything where you've stashed reference info in the project's notes field.",
    inputSchema: GetProjectInput,
    requiresToken: false,
    handler: (a) => getProject(a),
  },
  {
    name: "list_by_deadline_window",
    tier: "read",
    description:
      "Return to-dos whose deadline is on or before (today + daysAhead). Sorted by deadline ascending. " +
      "Use for 'what's due in the next N days?' workflows. Looks in Inbox, Anytime, Upcoming and Someday. " +
      "Default window: 7 days.",
    inputSchema: ListByDeadlineInput,
    requiresToken: false,
    handler: (a) => listByDeadline(a),
  },
  {
    name: "list_areas",
    tier: "read",
    description:
      "All Area names defined in Things. Pass includeIds for {id, name} pairs: names can repeat, and " +
      "update_area and delete_areas take ids.",
    inputSchema: ListAreasInput,
    requiresToken: false,
    handler: (a) => listAreas(a),
  },
  {
    name: "list_tags",
    tier: "read",
    description: "All tag names defined in Things.",
    inputSchema: NoInput,
    requiresToken: false,
    handler: () => listTags(),
  },

  // ---- snapshot + clone (templates-as-projects pattern) ----
  {
    name: "snapshot",
    tier: "read",
    description:
      "Return the current Things state: Areas, Tags, and Projects. " +
      "Backed by a 60-second in-memory cache; pass `force: true` to bypass. " +
      "Call this once at the start of a conversation to ground subsequent operations.",
    inputSchema: SnapshotInput,
    requiresToken: false,
    handler: (a) => getSnapshot(a),
  },
  {
    name: "clone_project",
    tier: "reorganize",
    description:
      "Duplicate an existing project (with all headings + child to-dos) and rename / relocate the clone. " +
      "Pattern: keep 'Template: New Client', 'Template: Trip' etc. as projects in a Templates Area, " +
      "then call this tool to instantiate them. Templates live in Things, editable on any device.",
    inputSchema: CloneProjectInput,
    requiresToken: true,
    handler: (a, d) => cloneProject(a, d),
  },

  // ---- navigation ----
  {
    name: "show",
    tier: "navigate",
    description:
      "Navigate the Things UI to a list, area, project, tag, or to-do. " +
      "Use built-in list IDs like 'inbox', 'today', 'upcoming', or pass a `query` like 'Garden'.",
    inputSchema: ShowInput,
    requiresToken: false,
    handler: (a, d) => show(a, d),
  },
  {
    name: "search",
    tier: "navigate",
    description: "Open the Things search UI, optionally with a query.",
    inputSchema: SearchInput,
    requiresToken: false,
    handler: (a, d) => search(a, d),
  },

  // ---- get one to-do ----
  {
    name: "get_todo",
    tier: "read",
    description:
      "Full detail for one to-do by id: status, tags, area, project, dates (including when it was completed " +
      "or canceled), and its whole notes body. For a project, use get_project.",
    inputSchema: GetTodoInput,
    requiresToken: false,
    handler: (a) => getTodo(a),
  },

  // ---- areas and tags (AppleScript, D-017) ----
  {
    name: "create_area",
    tier: "capture",
    description: "Create a new Area, optionally with tags (tags must exist). Returns the new area's id.",
    inputSchema: CreateAreaInput,
    requiresToken: false,
    handler: (a, d) => createAreaTool(a, d),
  },
  {
    name: "update_area",
    tier: "reorganize",
    description: "Rename an Area, replace its tags, or collapse or expand it in the sidebar. By id.",
    inputSchema: UpdateAreaInput,
    requiresToken: true,
    handler: (a, d) => updateAreaTool(a, d),
  },
  {
    name: "create_tag",
    tier: "capture",
    description: "Create a new tag, optionally nested under an existing parent tag.",
    inputSchema: CreateTagInput,
    requiresToken: false,
    handler: (a, d) => createTagTool(a, d),
  },
  {
    name: "update_tag",
    tier: "reorganize",
    description: "Rename a tag (every item keeps it), nest it under another tag, or set its keyboard shortcut.",
    inputSchema: UpdateTagInput,
    requiresToken: true,
    handler: (a, d) => updateTagTool(a, d),
  },

  // ---- status changes (URL scheme) ----
  {
    name: "cancel_todo",
    tier: "reorganize",
    description: "Mark a to-do canceled. It stays in Things and can be reopened.",
    inputSchema: CancelTodoInput,
    requiresToken: true,
    handler: (a, d) => cancelTodo(a, d),
  },
  {
    name: "complete_project",
    tier: "reorganize",
    description: "Mark a project complete. Its open to-dos are completed with it, as in the app.",
    inputSchema: CompleteProjectInput,
    requiresToken: true,
    handler: (a, d) => completeProject(a, d),
  },
  {
    name: "cancel_project",
    tier: "reorganize",
    description: "Mark a project canceled. It stays in Things and can be reopened.",
    inputSchema: CancelProjectInput,
    requiresToken: true,
    handler: (a, d) => cancelProject(a, d),
  },
  {
    name: "log_completed",
    tier: "reorganize",
    description: "Move completed and canceled items into the Logbook now, instead of waiting for Things to.",
    inputSchema: NoInput,
    requiresToken: true,
    handler: (a, d) => logCompletedTool(a, d),
  },

  // ---- destructive (AppleScript, D-017) ----
  {
    name: "delete_todos",
    tier: "destructive",
    description:
      "Move to-dos to the Things Trash, by id (1 to 50). They can be restored from the Trash in the app " +
      "until it is emptied. Project ids are skipped; use delete_projects.",
    inputSchema: DeleteTodosInput,
    requiresToken: true,
    handler: (a, d) => deleteTodos(a, d),
    describe: (a) => describeDeleteTodos(a),
  },
  {
    name: "delete_projects",
    tier: "destructive",
    description:
      "Move projects, with their to-dos, to the Things Trash, by id (1 to 50). Restorable from the Trash " +
      "in the app until it is emptied.",
    inputSchema: DeleteProjectsInput,
    requiresToken: true,
    handler: (a, d) => deleteProjects(a, d),
    describe: (a) => describeDeleteProjects(a),
  },
  {
    name: "delete_areas",
    tier: "destructive",
    description:
      "Delete Areas by id (1 to 50); list_areas with includeIds gives ids, and names can repeat. Things moves " +
      "what was in them to the Trash, but a deleted area itself cannot be restored.",
    inputSchema: DeleteAreasInput,
    requiresToken: true,
    handler: (a, d) => deleteAreas(a, d),
    describe: (a) => describeDeleteAreas(a),
  },
  {
    name: "delete_tag",
    tier: "destructive",
    description: "Delete a tag by name. Items that had it keep existing without it. Cannot be undone.",
    inputSchema: DeleteTagInput,
    requiresToken: true,
    handler: (a, d) => deleteTagTool(a, d),
    describe: (a) => describeDeleteTag(a),
  },
  {
    name: "empty_trash",
    tier: "destructive",
    description: "Permanently delete everything in the Things Trash. Cannot be undone.",
    inputSchema: NoInput,
    requiresToken: true,
    handler: (a, d) => emptyTrashTool(a, d),
    describe: () => describeEmptyTrash(),
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

export interface ToolCallResult {
  ok: boolean;
  data?: unknown;
  error?: string;
  policyDecision: string;
}

export interface RunDeps {
  log: (record: AuditRecord) => void;
  confirm: Confirmer;
  /** Time budget for the whole call; tests shorten it. */
  budgetMs?: number;
}

const DEFAULT_DEPS: RunDeps = { log: logCall, confirm: dialogConfirmer };

export interface CallOptions {
  /** The caller is a remote client, over the relay (D-022). */
  remote?: boolean;
  deps?: RunDeps;
}

/**
 * Execute a named tool with policy + audit. Validates input via the tool's
 * Zod schema before dispatch.
 */
export async function executeTool(
  name: string,
  rawArgs: unknown,
  { remote = false, deps = DEFAULT_DEPS }: CallOptions = {},
): Promise<ToolCallResult> {
  const tool = TOOL_MAP.get(name);
  if (!tool) {
    return { ok: false, error: `Unknown tool: ${name}`, policyDecision: "n/a" };
  }
  return runWithPolicy(tool, getToolPolicy(name, remote), rawArgs, deps, remote);
}

/**
 * The policy and audit steps, in order: deny, validate, rate limit, owner
 * confirmation, run. The last two share the call's time budget. Every path writes exactly one audit row. Exported with
 * its dependencies passed in, so the tests can drive it without Keychain,
 * the audit database or a dialog.
 */
export async function runWithPolicy(
  tool: ToolDef,
  policy: ToolPolicy,
  rawArgs: unknown,
  deps: RunDeps,
  remote = false,
): Promise<ToolCallResult> {
  const name = tool.name;
  const start = Date.now();

  // Deny first — don't even parse the args.
  if (policy.decision === "deny") {
    deps.log({
      tool: name,
      args: rawArgs,
      outcome: "denied",
      durationMs: Date.now() - start,
      policyDecision: policy.decision,
    });
    const why =
      remote && tool.tier !== "read"
        ? ". Things changes from remote clients go through eido proposals, which the owner approves. " +
          "Nothing was changed."
        : "";
    return { ok: false, error: `Policy denied tool: ${name}${why}`, policyDecision: policy.decision };
  }

  // Validate input.
  const parsed = tool.inputSchema.safeParse(rawArgs);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    deps.log({
      tool: name,
      args: rawArgs,
      outcome: "error",
      error: `input validation: ${msg}`,
      durationMs: Date.now() - start,
      policyDecision: policy.decision,
    });
    return { ok: false, error: `Invalid input: ${msg}`, policyDecision: policy.decision };
  }

  // Rate limit.
  if (policy.rateLimit && !checkAndRecordRateLimit(name, policy.rateLimit)) {
    const limStr = `${policy.rateLimit.count}/${policy.rateLimit.perSeconds}s`;
    deps.log({
      tool: name,
      args: parsed.data,
      outcome: "denied",
      error: `rate limit exceeded (${limStr})`,
      durationMs: Date.now() - start,
      policyDecision: policy.decision,
    });
    return {
      ok: false,
      error: `Rate limit exceeded for ${name}: ${limStr}`,
      policyDecision: policy.decision,
    };
  }

  // Everything from here on shares one time budget (D-021).
  const call = new Call(deps.budgetMs);
  const writes = tool.tier !== "read" && tool.tier !== "navigate";

  // Owner confirmation on the Mac. The summary is shown, never logged.
  if (policy.decision === "confirm") {
    let approved = false;
    try {
      approved = await call.run(async () => {
        let summary: string;
        try {
          summary = tool.describe ? await tool.describe(parsed.data) : genericSummary(parsed.data);
        } catch {
          summary = genericSummary(parsed.data);
        }
        return deps.confirm({ tool: name, summary });
      });
    } catch {
      // Out of time, or the dialog failed: not approved.
    }
    if (!approved) {
      deps.log({
        tool: name,
        args: parsed.data,
        outcome: "denied",
        error: "not approved on the Mac",
        durationMs: Date.now() - start,
        policyDecision: policy.decision,
      });
      return {
        ok: false,
        error:
          `${name} needs the owner's approval on the Mac, and it was not given ` +
          "(Deny, no answer in time, or nobody at the Mac). Nothing was changed.",
        policyDecision: policy.decision,
      };
    }
  }

  const dryRun = policy.decision === "dry-run";

  try {
    const data = await call.run(() => tool.handler(parsed.data, dryRun));
    deps.log({
      tool: name,
      args: parsed.data,
      outcome: dryRun ? "dry-run" : "ok",
      durationMs: Date.now() - start,
      policyDecision: policy.decision,
    });
    return { ok: true, data, policyDecision: policy.decision };
  } catch (err) {
    let msg = err instanceof Error ? err.message : String(err);
    if (isNotPermitted(err) && !call.urlSent) {
      msg =
        "Not run: macOS has not allowed this server to control Things (-1743). In System Settings > " +
        "Privacy & Security > Automation, turn on Things3 for the app that runs things-mcp, then retry. " +
        "Nothing was changed.";
    } else if (err instanceof NothingChangedError) {
      // Things answered, so the script having started leaves nothing in doubt.
    } else if (writes && call.writeStarted) {
      msg =
        `Outcome unknown: ${msg}. The change may or may not have been made. ` +
        "Read or search Things before retrying.";
    } else if (writes && err instanceof DeadlineError) {
      msg = `${msg}; nothing was changed`;
    } else if (tool.tier === "read" && err instanceof DeadlineError) {
      msg = `${msg}. ${READ_TIMEOUT_ADVICE}`;
    }
    deps.log({
      tool: name,
      args: parsed.data,
      outcome: "error",
      error: msg,
      durationMs: Date.now() - start,
      policyDecision: policy.decision,
    });
    return { ok: false, error: msg, policyDecision: policy.decision };
  } finally {
    if (writes && call.writeStarted) clearSnapshotCache();
  }
}

/** For a confirm tool with no `describe`: its arguments, shortened. */
export function genericSummary(args: unknown): string {
  const text = JSON.stringify(args ?? {});
  return `Arguments: ${text.length > 400 ? `${text.slice(0, 400)}...` : text}`;
}

/** Tools outside the destructive tier that replace or end existing data. */
const OVERWRITES = new Set([
  "update_todo", "update_project", "update_area", "update_tag", "bulk_reorganize",
  "complete_project", "cancel_todo", "cancel_project",
]);

/**
 * Writes where the same call twice leaves Things as once does. update_todo and
 * update_project are not: they can append notes or duplicate. Deletes are left
 * out because a second delete of a trashed item has not been tried.
 */
const IDEMPOTENT = new Set([
  "complete_todo", "complete_project", "cancel_todo", "cancel_project", "reschedule",
  "update_area", "update_tag", "log_completed", "show", "search",
]);

/**
 * How a tool is advertised to MCP clients. The description says what the
 * current policy does with it, so a client (and the model) knows up front
 * that a call will be refused or will wait for the owner. Annotations are
 * hints only; the policy is what enforces.
 */
export function toolAdvertisement(t: ToolDef, decision: Decision): Tool {
  const notes: string[] = [];
  if (t.requiresToken) notes.push("Reorganize tool: requires Things URL auth-token from Keychain.");
  if (decision === "confirm") notes.push("Asks the owner on the Mac before it runs; may be refused.");
  if (decision === "deny") notes.push("Turned off by policy.");
  if (decision === "dry-run") notes.push("Policy runs it as a dry run: nothing is changed.");
  // show and search change nothing stored, but they move the owner's screen.
  const readOnly = t.tier === "read";
  return {
    name: t.name,
    description: t.description + notes.map((n) => ` [${n}]`).join(""),
    inputSchema: z.toJSONSchema(t.inputSchema, { target: "draft-7", io: "input" }) as Tool["inputSchema"],
    annotations: {
      readOnlyHint: readOnly,
      destructiveHint: t.tier === "destructive" || OVERWRITES.has(t.name),
      idempotentHint: readOnly || IDEMPOTENT.has(t.name),
      openWorldHint: false,
    },
  };
}
