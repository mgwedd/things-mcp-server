/**
 * Zod schemas for tool inputs. Used to validate incoming MCP tool calls
 * before passing arguments to the URL-builder / AppleScript layers.
 */

import { z } from "zod";

// ---------- shared ----------

const When = z
  .string()
  .min(1)
  .describe(
    "When to schedule. One of: 'today', 'tomorrow', 'evening', 'anytime', 'someday', " +
      "a date 'yyyy-mm-dd', or a date+time 'yyyy-mm-dd@HH:MM'. " +
      "Natural language ('next monday', 'in 3 days') also works but must be English.",
  );

/** One line, so the new item can be found again by its exact title. */
const Title = z.string().trim().min(1).regex(/^[^\r\n]*$/, "A title is one line.");

const TagList = z
  .array(z.string())
  .describe("Tag names. Tags must already exist in Things; unknown tags are silently ignored.");

// ---------- capture ----------

export const AddTodoInput = z.object({
  title: Title.optional().describe("Title of the to-do."),
  titles: z.array(Title).min(1).max(50).optional().describe("Create multiple to-dos at once. Takes priority over `title`."),
  notes: z.string().optional().describe("Notes body (max 10,000 chars)."),
  when: When.optional(),
  deadline: z.string().optional().describe("Deadline date 'yyyy-mm-dd'."),
  tags: TagList.optional(),
  checklistItems: z.array(z.string()).optional().describe("Checklist items (max 100)."),
  list: z.string().optional().describe("Title of an Area or Project to add into. If omitted and `when` is also omitted, goes to Inbox."),
  listId: z.string().optional().describe("ID of an Area or Project. Takes precedence over `list`."),
  heading: z.string().optional().describe("Title of a heading within the target project."),
  headingId: z.string().optional(),
  reveal: z.boolean().optional().default(false),
}).strict().refine((v) => v.title !== undefined || v.titles !== undefined, {
  message: "Must provide `title` or `titles`.",
});

export const AddProjectInput = z.object({
  title: Title.describe("Project title."),
  notes: z.string().optional(),
  when: When.optional(),
  deadline: z.string().optional(),
  tags: TagList.optional(),
  area: z.string().optional().describe("Area title."),
  areaId: z.string().optional(),
  todos: z.array(z.string()).optional().describe("Initial to-dos to create inside the project."),
  reveal: z.boolean().optional().default(false),
}).strict();

// Only the title is checked: it is what finds the new item again, so what is
// sent has to be what is searched for. Everything else passes through to Things.
const BulkCreateItem = z.object({
  attributes: z.object({ title: Title.optional() }).passthrough().optional(),
  type: z.string().optional(),
  operation: z.unknown().optional(),
}).passthrough();

export const BulkCreateInput = z.object({
  data: z.array(BulkCreateItem).max(50, "bulk_create takes at most 50 items per call; send the rest in further calls.").describe(
    "At most 50 items. " +
    "JSON array per Things JSON spec (https://culturedcode.com/things/support/articles/2803573/). " +
      "Each element is a {type, attributes} object; type is 'to-do', 'project', 'heading', or 'checklist-item'. " +
      "Operation must be 'create' (omit `operation` field) — use bulk_reorganize for updates.",
  ),
  reveal: z.boolean().optional().default(false),
}).strict();

// ---------- reorganize ----------

export const UpdateTodoInput = z.object({
  id: z.string().describe("ID of the to-do to update."),
  title: z.string().optional(),
  notes: z.string().optional().describe("Replaces existing notes. Use prependNotes/appendNotes to add."),
  prependNotes: z.string().optional(),
  appendNotes: z.string().optional(),
  when: z.union([When, z.literal("")]).optional().describe("'' clears the field."),
  deadline: z.union([z.string(), z.literal("")]).optional(),
  tags: TagList.optional().describe("Replaces existing tags."),
  addTags: TagList.optional().describe("Appends to existing tags."),
  checklistItems: z.array(z.string()).optional(),
  prependChecklistItems: z.array(z.string()).optional(),
  appendChecklistItems: z.array(z.string()).optional(),
  list: z.string().optional(),
  listId: z.string().optional(),
  heading: z.string().optional(),
  headingId: z.string().optional(),
  completed: z.boolean().optional(),
  canceled: z.boolean().optional(),
  reveal: z.boolean().optional(),
  duplicate: z.boolean().optional().describe("If true, duplicate first then update."),
}).strict();

export const UpdateProjectInput = z.object({
  id: z.string(),
  title: z.string().optional(),
  notes: z.string().optional(),
  prependNotes: z.string().optional(),
  appendNotes: z.string().optional(),
  when: z.union([When, z.literal("")]).optional(),
  deadline: z.union([z.string(), z.literal("")]).optional(),
  tags: TagList.optional(),
  addTags: TagList.optional(),
  area: z.string().optional(),
  areaId: z.string().optional(),
  completed: z.boolean().optional(),
  canceled: z.boolean().optional(),
  reveal: z.boolean().optional(),
  duplicate: z.boolean().optional(),
}).strict();

export const CompleteTodoInput = z.object({
  id: z.string(),
}).strict();

export const CloneProjectInput = z.object({
  id: z.string().describe("ID of the source/template project to duplicate."),
  title: Title.describe("Title for the new (cloned) project."),
  area: z.string().optional().describe("Area name to place the clone in. Defaults to keeping the source's area."),
  areaId: z.string().optional().describe("Area ID; takes precedence over `area`."),
  when: z.union([When, z.literal("")]).optional().describe("Start date for the new project. '' clears."),
  deadline: z.union([z.string(), z.literal("")]).optional(),
  addTags: TagList.optional().describe("Tags to add to the clone (must exist in Things)."),
}).strict();

export const RescheduleInput = z.object({
  id: z.string(),
  when: z.union([When, z.literal("")]),
}).strict();

// The fields the Things JSON spec allows on an update
// (https://culturedcode.com/things/support/articles/2803573/).
const Notes = z.string().max(10_000);
const ChecklistItems = z.array(
  z.object({
    type: z.literal("checklist-item"),
    attributes: z.object({
      title: z.string(),
      completed: z.boolean().optional(),
      canceled: z.boolean().optional(),
    }).strict(),
  }).strict(),
).max(100);

const SharedAttributes = {
  title: z.string().optional(),
  notes: Notes.optional(),
  "prepend-notes": Notes.optional(),
  "append-notes": Notes.optional(),
  when: z.string().optional(),
  deadline: z.string().optional(),
  tags: z.array(z.string()).optional(),
  "add-tags": z.array(z.string()).optional(),
  completed: z.boolean().optional(),
  canceled: z.boolean().optional(),
  "creation-date": z.string().optional(),
  "completion-date": z.string().optional(),
};

const BulkUpdateItem = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("to-do"),
    operation: z.literal("update"),
    id: z.string().min(1),
    attributes: z.object({
      ...SharedAttributes,
      "checklist-items": ChecklistItems.optional(),
      "prepend-checklist-items": ChecklistItems.optional(),
      "append-checklist-items": ChecklistItems.optional(),
      "list-id": z.string().optional(),
      list: z.string().optional(),
      "heading-id": z.string().optional(),
      heading: z.string().optional(),
    }).strict(),
  }).strict(),
  z.object({
    type: z.literal("project"),
    operation: z.literal("update"),
    id: z.string().min(1),
    attributes: z.object({
      ...SharedAttributes,
      "area-id": z.string().optional(),
      area: z.string().optional(),
    }).strict(),
  }).strict(),
]);

export const BulkReorganizeInput = z.object({
  data: z.array(BulkUpdateItem).min(1).max(50).describe(
    "Up to 50 updates per the Things JSON spec: {type: 'to-do' | 'project', operation: 'update', id, attributes}. " +
      "Auth-token is automatically injected.",
  ),
  reveal: z.boolean().optional().default(false),
}).strict();

// ---------- read ----------

export const FindTodosInput = z.object({
  query: z.string().min(1).describe("Substring match against to-do name and notes."),
  max: z.number().int().positive().max(200).optional().default(50),
}).strict();

export const ListTodosInput = z.object({
  from: z.enum([
    "inbox", "today", "anytime", "upcoming", "someday", "logbook", "trash",
    "area", "tag", "project",
  ]).describe(
    "Source list. Built-in lists ('inbox'/'today'/'anytime'/'upcoming'/'someday'/'logbook'/'trash') need no name. " +
      "'area' and 'project' take `id` or `name`; 'tag' takes `name`.",
  ),
  name: z.string().optional().describe(
    "Area name, tag name, or project name (depending on `from`). Area names can repeat in Things; " +
      "a name reads every area that has it.",
  ),
  id: z.string().optional().describe("Area or project ID. Takes precedence over `name`."),
  limit: z.number().int().min(1).max(500).optional().default(100).describe("Most to-dos to return."),
  offset: z.number().int().min(0).optional().default(0).describe("To-dos to skip; use `nextOffset`."),
}).strict();

export const GetProjectInput = z.object({
  name: z.string().optional().describe("Project name. Uses first matching project."),
  id: z.string().optional().describe("Project ID. Takes precedence over `name`."),
}).strict().refine((v) => Boolean(v.name) || Boolean(v.id), {
  message: "Must provide either `name` or `id`.",
});

export const ListByDeadlineInput = z.object({
  daysAhead: z.number().int().min(0).max(365).default(7).describe(
    "Window in days. Returns to-dos whose deadline is on or before (today + daysAhead). Default 7.",
  ),
}).strict();

export const GetTodoInput = z.object({
  id: z.string().min(1).describe("ID of the to-do."),
}).strict();

export const ListAreasInput = z.object({
  includeIds: z.boolean().optional().default(false).describe(
    "Return {id, name} for each area instead of names only. Area names can repeat; ids cannot.",
  ),
}).strict();

// ---------- areas and tags (AppleScript, D-017) ----------

const AreaTags = z.array(z.string().min(1)).describe("Tag names for the area. Tags must already exist.");

export const CreateAreaInput = z.object({
  name: z.string().min(1).describe("Name of the new area."),
  tags: AreaTags.optional(),
}).strict();

export const UpdateAreaInput = z.object({
  id: z.string().min(1).describe("ID of the area (list_areas with includeIds)."),
  name: z.string().min(1).optional().describe("New name."),
  tags: AreaTags.optional().describe("Replaces the area's tags. [] removes them all."),
  collapsed: z.boolean().optional().describe("Collapse or expand the area in the sidebar."),
}).strict().refine((v) => v.name !== undefined || v.tags !== undefined || v.collapsed !== undefined, {
  message: "Change at least one of `name`, `tags`, `collapsed`.",
});

export const CreateTagInput = z.object({
  name: z.string().min(1).describe("Name of the new tag."),
  parent: z.string().min(1).optional().describe("Name of an existing tag to nest it under."),
}).strict();

export const UpdateTagInput = z.object({
  name: z.string().min(1).describe("Current name of the tag."),
  newName: z.string().min(1).optional().describe("New name. Every item with the tag keeps it under the new name."),
  parent: z.string().min(1).optional().describe("Name of an existing tag to nest it under."),
  shortcut: z.string().max(1).optional().describe("One-key keyboard shortcut; '' clears it."),
}).strict().refine((v) => v.newName !== undefined || v.parent !== undefined || v.shortcut !== undefined, {
  message: "Change at least one of `newName`, `parent`, `shortcut`.",
});

// ---------- status changes (URL scheme) ----------

export const CancelTodoInput = z.object({ id: z.string().min(1) }).strict();
export const CompleteProjectInput = z.object({ id: z.string().min(1) }).strict();
export const CancelProjectInput = z.object({ id: z.string().min(1) }).strict();

// ---------- destructive (AppleScript, D-017) ----------

const IdBatch = z.array(z.string().min(1)).min(1).max(50);

export const DeleteTodosInput = z.object({
  ids: IdBatch.describe("IDs of the to-dos to move to the Trash (1 to 50). Project ids are skipped."),
}).strict();

export const DeleteProjectsInput = z.object({
  ids: IdBatch.describe("IDs of the projects to move to the Trash, with their to-dos (1 to 50)."),
}).strict();

export const DeleteAreasInput = z.object({
  ids: IdBatch.describe(
    "IDs of the areas to delete (1 to 50); list_areas with includeIds gives them. By id because area names repeat.",
  ),
}).strict();

export const DeleteTagInput = z.object({
  name: z.string().min(1).describe("Name of the tag to delete. Items keep existing, without the tag."),
}).strict();

export const NoInput = z.object({}).strict();

// ---------- show / search ----------

export const ShowInput = z.object({
  id: z.string().optional().describe(
    "Built-in list IDs ('inbox', 'today', 'anytime', 'upcoming', 'someday', 'logbook', 'tomorrow', 'deadlines', 'repeating', 'all-projects', 'logged-projects'), or item/list ID.",
  ),
  query: z.string().optional().describe("Name of an area/project/tag to navigate to. Ignored if `id` is set."),
  filter: z.array(z.string()).optional().describe("Tag names to filter by."),
}).strict();

export const SearchInput = z.object({
  query: z.string().optional(),
}).strict();
