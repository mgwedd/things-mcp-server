/**
 * Checks around writes (D-021). The URL scheme reports nothing back: `open`
 * exits 0 whether or not Things did anything. So a write by id first checks
 * that the item exists, and a create looks the new item up afterwards.
 */

import { getIdsByTitle, getItemRefs, type ItemRef, type WritableKind } from "../applescript.js";
import { stepTimeout, withinDeadline } from "../deadline.js";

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

/** Resolves when the last create queued so far has finished. */
let lastCreate: Promise<void> = Promise.resolve();

/**
 * Creates run one at a time in this process: a second one in flight with the
 * same title would look new to the first. Returns the release. Waiting counts
 * against the call's budget, and giving up leaves nothing sent.
 */
async function lockCreates(): Promise<() => void> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ahead = lastCreate;
  lastCreate = ahead.then(() => held);
  try {
    await withinDeadline(ahead);
  } catch (err) {
    release();
    throw err;
  }
  return release;
}

export interface Titled {
  kind: WritableKind;
  titles: string[];
}

/**
 * Run `create`, then return the ids of the items with these titles that did
 * not exist before it, group by group. Throws when Things does not show them
 * all in time.
 */
export async function createAndFindAll(groups: Titled[], create: () => Promise<void>): Promise<string[]> {
  const release = await lockCreates();
  try {
    const wanted = groups.filter((g) => g.titles.length > 0);
    const before: Set<string>[] = [];
    for (const g of wanted) before.push(new Set((await getIdsByTitle(g.kind, g.titles)).flat()));
    await create();
    const end = Date.now() + createWait.timeoutMs;
    for (;;) {
      const found: string[] = [];
      let missing: Titled | undefined;
      for (const [i, g] of wanted.entries()) {
        const fresh = (await getIdsByTitle(g.kind, g.titles)).map((ids) => ids.filter((id) => !before[i]!.has(id)));
        // A title given twice needs two new ids; both entries see the same list.
        const ids = [...new Set(fresh.flat())];
        found.push(...ids);
        if (!fresh.every((f) => f.length > 0) || ids.length < g.titles.length) missing = g;
      }
      if (!missing) return found;
      if (Date.now() >= end) {
        const total = wanted.reduce((n, g) => n + g.titles.length, 0);
        throw new Error(
          `Things did not show the new ${WORDS[missing.kind]}${missing.titles.length > 1 ? "s" : ""} ` +
            `(${found.length} of ${total} found)`,
        );
      }
      await new Promise((r) => setTimeout(r, stepTimeout(createWait.intervalMs)));
    }
  } finally {
    release();
  }
}

export function createAndFind(kind: WritableKind, titles: string[], create: () => Promise<void>): Promise<string[]> {
  return createAndFindAll([{ kind, titles }], create);
}
