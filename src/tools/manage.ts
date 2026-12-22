/**
 * Tools for what the Things URL scheme cannot do: areas and tags, the
 * Logbook, and deletes (D-017). They go through AppleScript
 * (applescript-write.ts).
 *
 * The tier split holds for them too. Tools that change or remove existing
 * data first load the Things auth-token from Keychain, although AppleScript
 * does not use it, so a Mac without the token can still only add things.
 * Creating an area or a tag is capture and needs no token.
 *
 * Each destructive tool also has a `describe` that reads what the call would
 * touch, for the owner's confirmation dialog (policy decision "confirm").
 */

import { z } from "zod";
import {
  createArea,
  createTag,
  deleteItems,
  deleteTag,
  emptyTrash,
  getItemsInfo,
  getTagUsage,
  getTrashCount,
  logCompleted,
  updateArea,
  updateTag,
  type DeleteResult,
  type ItemInfo,
  type ItemKind,
} from "../applescript-write.js";
import { NothingChangedError } from "../errors.js";
import { getThingsToken } from "../keychain.js";
import {
  CancelProjectInput,
  CancelTodoInput,
  CompleteProjectInput,
  CreateAreaInput,
  CreateTagInput,
  DeleteAreasInput,
  DeleteProjectsInput,
  DeleteTagInput,
  DeleteTodosInput,
  UpdateAreaInput,
  UpdateTagInput,
} from "../types.js";
import type { ToolResult } from "./add.js";
import { updateProject, updateTodo } from "./update.js";

/** Reorganize and destructive tools refuse to run without the Things token. */
async function requireToken(): Promise<void> {
  await getThingsToken();
}

// --------------------------- status changes --------------------------------

export function cancelTodo(args: z.infer<typeof CancelTodoInput>, dryRun: boolean): Promise<ToolResult> {
  return updateTodo({ id: args.id, canceled: true }, dryRun);
}

export function completeProject(args: z.infer<typeof CompleteProjectInput>, dryRun: boolean): Promise<ToolResult> {
  return updateProject({ id: args.id, completed: true }, dryRun);
}

export function cancelProject(args: z.infer<typeof CancelProjectInput>, dryRun: boolean): Promise<ToolResult> {
  return updateProject({ id: args.id, canceled: true }, dryRun);
}

// -------------------------------- areas ------------------------------------

export async function createAreaTool(
  args: z.infer<typeof CreateAreaInput>,
  dryRun: boolean,
): Promise<ToolResult & { id?: string }> {
  if (dryRun) return { message: `Dry run: would create area "${args.name}".`, dryRun: true };
  const id = await createArea(args.name, args.tags);
  return { id, message: `Created area "${args.name}"` };
}

export async function updateAreaTool(args: z.infer<typeof UpdateAreaInput>, dryRun: boolean): Promise<ToolResult> {
  await requireToken();
  if (dryRun) return { message: `Dry run: would update area ${args.id}.`, dryRun: true };
  const changes = {
    ...(args.name !== undefined ? { name: args.name } : {}),
    ...(args.tags !== undefined ? { tags: args.tags } : {}),
    ...(args.collapsed !== undefined ? { collapsed: args.collapsed } : {}),
  };
  if (!(await updateArea(args.id, changes))) throw new NothingChangedError(`Area not found: id ${args.id}`);
  return { message: `Updated area ${args.id}` };
}

// -------------------------------- tags -------------------------------------

export async function createTagTool(args: z.infer<typeof CreateTagInput>, dryRun: boolean): Promise<ToolResult> {
  if (dryRun) return { message: `Dry run: would create tag "${args.name}".`, dryRun: true };
  if ((await createTag(args.name, args.parent)) === "no-parent") {
    throw new NothingChangedError(`Parent tag not found: "${args.parent}"`);
  }
  return { message: `Created tag "${args.name}"${args.parent ? ` under "${args.parent}"` : ""}` };
}

export async function updateTagTool(args: z.infer<typeof UpdateTagInput>, dryRun: boolean): Promise<ToolResult> {
  await requireToken();
  if (dryRun) return { message: `Dry run: would update tag "${args.name}".`, dryRun: true };
  const changes = {
    ...(args.newName !== undefined ? { newName: args.newName } : {}),
    ...(args.parent !== undefined ? { parent: args.parent } : {}),
    ...(args.shortcut !== undefined ? { shortcut: args.shortcut } : {}),
  };
  const out = await updateTag(args.name, changes);
  if (out === "missing") throw new NothingChangedError(`Tag not found: "${args.name}"`);
  if (out === "no-parent") throw new NothingChangedError(`Parent tag not found: "${args.parent}"`);
  return { message: `Updated tag "${args.name}"` };
}

// ------------------------------- logbook -----------------------------------

export async function logCompletedTool(_args: unknown, dryRun: boolean): Promise<ToolResult> {
  await requireToken();
  if (dryRun) return { message: "Dry run: would move completed items to the Logbook.", dryRun: true };
  await logCompleted();
  return { message: "Moved completed and canceled items to the Logbook" };
}

// ------------------------------- deletes -----------------------------------

const KIND_WORDS: Record<ItemKind, { one: string; many: string }> = {
  "to do": { one: "to-do", many: "to-dos" },
  project: { one: "project", many: "projects" },
  area: { one: "area", many: "areas" },
};

function plural(n: number, kind: ItemKind): string {
  return `${n} ${n === 1 ? KIND_WORDS[kind].one : KIND_WORDS[kind].many}`;
}

/** Names, with repeats counted, so 23 areas of one name read as one line. */
export function nameLines(items: ItemInfo[], max = 12): string[] {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
  const lines = [...counts.entries()].map(([name, n]) => `- ${name || "(no name)"}${n > 1 ? ` (x${n})` : ""}`);
  return lines.length > max ? [...lines.slice(0, max), `- and ${lines.length - max} more`] : lines;
}

/** The confirmation text for deleting `ids` of `kind`, from what Things reports. */
export function describeDelete(kind: ItemKind, ids: string[], info: ItemInfo[]): string {
  const found = info.filter((i) => i.found && !i.wrongKind);
  const missing = info.filter((i) => !i.found).length;
  const projects = info.filter((i) => i.wrongKind).length;
  const inside = found.reduce((sum, i) => sum + i.contents, 0);
  const head =
    kind === "area"
      ? `Delete ${plural(found.length, kind)}. Things moves the ${inside} items in them to the Trash; ` +
        "the areas themselves cannot be restored."
      : kind === "project"
        ? `Move ${plural(found.length, kind)}, and the ${inside} to-dos in them, to the Trash.`
        : `Move ${plural(found.length, kind)} to the Trash.`;
  const notes: string[] = [];
  if (missing > 0) notes.push(`${missing} of the ${ids.length} ids were not found and are skipped.`);
  if (projects > 0) notes.push(`${projects} ids are projects, not to-dos, and are skipped.`);
  return [head, ...nameLines(found), ...notes].join("\n");
}

async function describeOrFallback(kind: ItemKind, ids: string[]): Promise<string> {
  try {
    return describeDelete(kind, ids, await getItemsInfo(kind, ids));
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return `Delete ${ids.length} ${KIND_WORDS[kind].many} by id. Things could not be read to name them (${why}).`;
  }
}

async function deleteTool(
  kind: ItemKind,
  ids: string[],
  dryRun: boolean,
): Promise<DeleteResult & { message: string; dryRun?: boolean }> {
  await requireToken();
  if (dryRun) {
    const info = await getItemsInfo(kind, ids);
    return {
      deleted: [],
      missing: info.filter((i) => !i.found).map((i) => i.id),
      skippedProjects: info.filter((i) => i.wrongKind).map((i) => i.id),
      message: `Dry run, nothing deleted. ${describeDelete(kind, ids, info)}`,
      dryRun: true,
    };
  }
  const result = await deleteItems(kind, ids);
  return { ...result, message: `Deleted ${plural(result.deleted.length, kind)}` };
}

export function deleteTodos(args: z.infer<typeof DeleteTodosInput>, dryRun: boolean) {
  return deleteTool("to do", args.ids, dryRun);
}
export function deleteProjects(args: z.infer<typeof DeleteProjectsInput>, dryRun: boolean) {
  return deleteTool("project", args.ids, dryRun);
}
export function deleteAreas(args: z.infer<typeof DeleteAreasInput>, dryRun: boolean) {
  return deleteTool("area", args.ids, dryRun);
}

export const describeDeleteTodos = (a: z.infer<typeof DeleteTodosInput>) => describeOrFallback("to do", a.ids);
export const describeDeleteProjects = (a: z.infer<typeof DeleteProjectsInput>) => describeOrFallback("project", a.ids);
export const describeDeleteAreas = (a: z.infer<typeof DeleteAreasInput>) => describeOrFallback("area", a.ids);

export async function deleteTagTool(args: z.infer<typeof DeleteTagInput>, dryRun: boolean): Promise<ToolResult> {
  await requireToken();
  if (dryRun) return { message: `Dry run: would delete tag "${args.name}".`, dryRun: true };
  if (!(await deleteTag(args.name))) throw new NothingChangedError(`Tag not found: "${args.name}"`);
  return { message: `Deleted tag "${args.name}"` };
}

export async function describeDeleteTag(args: z.infer<typeof DeleteTagInput>): Promise<string> {
  try {
    const n = await getTagUsage(args.name);
    if (n === null) return `Delete tag "${args.name}". Things has no tag with that name.`;
    return `Delete tag "${args.name}". ${n} to-dos lose the tag; they are not deleted.`;
  } catch {
    return `Delete tag "${args.name}". Things could not be read to count its to-dos.`;
  }
}

export async function emptyTrashTool(_args: unknown, dryRun: boolean): Promise<ToolResult> {
  await requireToken();
  if (dryRun) {
    return { message: `Dry run: would permanently delete the ${await getTrashCount()} items in the Trash.`, dryRun: true };
  }
  await emptyTrash();
  return { message: "Emptied the Things Trash" };
}

export async function describeEmptyTrash(): Promise<string> {
  try {
    return `Permanently delete the ${await getTrashCount()} items in the Things Trash. This cannot be undone.`;
  } catch {
    return "Permanently delete everything in the Things Trash. This cannot be undone.";
  }
}
