/**
 * Read tools — query Things via AppleScript. No auth-token, but Automation
 * permission must be granted on first run.
 */

import { z } from "zod";
import {
  getAreaNames,
  getAreas,
  getProjectDetail,
  getTagNames,
  getTodoDetail,
  getTodos,
  getTodosByDeadlineWindow,
  getTodosForArea,
  getTodosForProject,
  getTodosForTag,
  searchTodos,
  type AreaInfo,
  type ProjectDetail,
  type TodoDetail,
  type TodoPage,
  type TodoSummary,
} from "../applescript.js";
import {
  FindTodosInput,
  GetProjectInput,
  GetTodoInput,
  ListAreasInput,
  ListByDeadlineInput,
  ListTodosInput,
} from "../types.js";

export interface ListResult {
  count: number;
  items: TodoSummary[];
}

export interface PagedResult extends ListResult {
  /** Matching to-dos in the whole list. */
  total: number;
  offset: number;
  /** Pass as `offset` for the rest; absent when this is the end. */
  nextOffset?: number;
}

/** Keeps a page far below the relay's 4 MB limit, however long the notes are. */
export const MAX_PAGE_BYTES = 1_000_000;

const BUILTIN_LIST_MAP: Record<string, string> = {
  inbox: "Inbox",
  today: "Today",
  anytime: "Anytime",
  upcoming: "Upcoming",
  someday: "Someday",
  logbook: "Logbook",
  trash: "Trash",
};

/**
 * Unified to-do listing. Drives Inbox/Today/Anytime/Upcoming/Someday/Logbook
 * built-in lists, plus by-area / by-tag / by-project filters.
 */
export async function listTodos(args: z.infer<typeof ListTodosInput>): Promise<PagedResult> {
  const page = { offset: args.offset, limit: args.limit };
  let found: TodoPage;
  switch (args.from) {
    case "inbox":
    case "today":
    case "anytime":
    case "upcoming":
    case "someday":
    case "logbook":
    case "trash":
      found = await getTodos(BUILTIN_LIST_MAP[args.from]!, page);
      break;
    case "area":
      // Ask the area itself. Filtering all of Anytime by area name read every
      // open to-do first, and timed out on a large library.
      if (!args.id && !args.name) throw new Error("from='area' requires `id` or `name`.");
      found = await getTodosForArea(args.id ? { id: args.id } : { name: args.name! }, page);
      break;
    case "tag":
      if (!args.name) throw new Error("from='tag' requires `name`.");
      found = await getTodosForTag(args.name, page);
      break;
    case "project":
      if (!args.id && !args.name) throw new Error("from='project' requires `name` or `id`.");
      found = await getTodosForProject(args.id ? { id: args.id } : { name: args.name! }, page);
      break;
  }
  return pageResult(found, args.offset);
}

/** Cuts a page at MAX_PAGE_BYTES, always keeping at least one item. */
function pageResult({ total, items }: TodoPage, offset: number): PagedResult {
  let bytes = 0;
  let count = 0;
  for (const item of items) {
    bytes += Buffer.byteLength(JSON.stringify(item, null, 2));
    if (count > 0 && bytes > MAX_PAGE_BYTES) break;
    count++;
  }
  const next = offset + count;
  return {
    count,
    total,
    offset,
    ...(count > 0 && next < total ? { nextOffset: next } : {}),
    items: items.slice(0, count),
  };
}

export async function findTodos(args: z.infer<typeof FindTodosInput>): Promise<ListResult> {
  const items = await searchTodos(args.query, args.max);
  return { count: items.length, items };
}

export async function getProject(args: z.infer<typeof GetProjectInput>): Promise<ProjectDetail> {
  const detail = args.id
    ? await getProjectDetail({ id: args.id })
    : await getProjectDetail({ name: args.name! });
  if (!detail) {
    const ref = args.id ? `id ${args.id}` : `name "${args.name}"`;
    throw new Error(`Project not found: ${ref}`);
  }
  return detail;
}

export async function listByDeadline(args: z.infer<typeof ListByDeadlineInput>): Promise<ListResult> {
  const items = await getTodosByDeadlineWindow(args.daysAhead);
  return { count: items.length, items };
}

export async function listAreas(
  args: z.infer<typeof ListAreasInput>,
): Promise<{ count: number; areas: string[] | AreaInfo[] }> {
  const areas = args.includeIds ? await getAreas() : await getAreaNames();
  return { count: areas.length, areas };
}

export async function getTodo(args: z.infer<typeof GetTodoInput>): Promise<TodoDetail> {
  const detail = await getTodoDetail(args.id);
  if (!detail) throw new Error(`To-do not found: id ${args.id} (for a project, use get_project)`);
  return detail;
}

export async function listTags(): Promise<{ count: number; tags: string[] }> {
  const tags = await getTagNames();
  return { count: tags.length, tags };
}
