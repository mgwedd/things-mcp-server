/**
 * Capture tools — create new to-dos and projects. No auth-token required.
 */

import { z } from "zod";
import { buildAddProjectUrl, buildAddUrl, openUrl } from "../things-url.js";
import { AddProjectInput, AddTodoInput } from "../types.js";
import { createAndFind } from "./verify.js";

export interface ToolResult {
  url?: string;
  /** Id of the one item a create made. */
  id?: string;
  /** Ids of every item a create made. */
  ids?: string[];
  message: string;
  dryRun?: boolean;
}

export async function addTodo(args: z.infer<typeof AddTodoInput>, dryRun: boolean): Promise<ToolResult> {
  const url = buildAddUrl(args);
  if (dryRun) return { url, message: "Dry run — URL not invoked.", dryRun: true };
  const titles = args.titles ?? [args.title!];
  const ids = await createAndFind("to do", titles, () => openUrl(url));
  return {
    url,
    ids,
    ...(ids.length === 1 ? { id: ids[0]! } : {}),
    message: args.titles
      ? `Created ${args.titles.length} to-dos.`
      : `Created to-do: ${args.title ?? "(no title)"}`,
  };
}

export async function addProject(args: z.infer<typeof AddProjectInput>, dryRun: boolean): Promise<ToolResult> {
  const url = buildAddProjectUrl(args);
  if (dryRun) return { url, message: "Dry run — URL not invoked.", dryRun: true };
  const ids = await createAndFind("project", [args.title], () => openUrl(url));
  return {
    url,
    ids,
    ...(ids.length === 1 ? { id: ids[0]! } : {}),
    message: `Created project: ${args.title}${args.area ? ` in ${args.area}` : ""}${
      args.todos ? ` with ${args.todos.length} to-dos` : ""
    }`,
  };
}
