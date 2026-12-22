/**
 * Checks around writes (D-021). The URL scheme reports nothing back: `open`
 * exits 0 whether or not Things did anything. So a write by id first checks
 * that the item exists, and a create looks the new item up afterwards.
 */

import { getIdsByTitle, getItemRefs, type ItemRef, type WritableKind } from "../applescript.js";
import { stepTimeout } from "../deadline.js";

const WORDS: Record<WritableKind, string> = { "to do": "to-do", project: "project" };

/** How long to wait for Things to show a created item. Tests shorten it. */
export const createWait = { intervalMs: 500, timeoutMs: 15_000 };

/** Throws unless every id is an existing item of the wanted kind. */
export async function requireItems(wanted: { id: string; kind: WritableKind }[]): Promise<ItemRef[]> {
  const refs = await getItemRefs(wanted.map((w) => w.id));
  const found = new Map(refs.map((r) => [r.id, r]));
  const problems: string[] = [];
  const out: ItemRef[] = [];
  for (const { id, kind } of wanted) {
    const ref = found.get(id);
    if (!ref || ref.kind === null) problems.push(`${WORDS[kind]} not found: id ${id}`);
    else if (ref.kind !== kind) problems.push(`id ${id} is a ${WORDS[ref.kind]}, not a ${WORDS[kind]}`);
    else out.push(ref);
  }
  if (problems.length > 0) throw new Error(`${problems.join("; ")}. Nothing was changed.`);
  return out;
}

export async function requireItem(id: string, kind: WritableKind): Promise<ItemRef> {
  const [ref] = await requireItems([{ id, kind }]);
  return ref!;
}

/**
 * Run `create`, then return the ids of the items with these titles that did
 * not exist before it. Throws when Things does not show them all in time.
 */
export async function createAndFind(
  kind: WritableKind,
  titles: string[],
  create: () => Promise<void>,
): Promise<string[]> {
  if (titles.length === 0) {
    await create();
    return [];
  }
  const before = new Set((await getIdsByTitle(kind, titles)).flat());
  await create();
  const end = Date.now() + createWait.timeoutMs;
  for (;;) {
    const fresh = (await getIdsByTitle(kind, titles)).map((ids) => ids.filter((id) => !before.has(id)));
    // A title given twice needs two new ids; both entries see the same list.
    const ids = [...new Set(fresh.flat())];
    if (fresh.every((f) => f.length > 0) && ids.length >= titles.length) return ids;
    if (Date.now() >= end) {
      throw new Error(
        `Things did not show the new ${WORDS[kind]}${titles.length > 1 ? "s" : ""} ` +
          `(${ids.length} of ${titles.length} found)`,
      );
    }
    await new Promise((r) => setTimeout(r, stepTimeout(createWait.intervalMs)));
  }
}
