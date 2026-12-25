/** Checks on the host agent's checklist before it is used: field shapes, requirement ids, and cycles. */

import type { Item, ItemActor, ItemKind } from "../core/types.ts";

/** A longer checklist does not fit a request, and is a sign the host agent should split the work. */
export const MAX_ITEMS = 30;

const ACTORS = new Set<ItemActor>(["agent", "human", "host"]);
const KINDS = new Set<ItemKind>(["act", "condition", "compare", "collect", "read"]);
const TYPES = new Set(["state", "event"]);
const ID = /^[A-Za-z0-9_-]{1,32}$/;

/** A requirement entry is an id, or an array of ids where any one satisfies it. */
function entries(item: Item): (string | string[])[] {
  return item.requires ?? [];
}

/** Problems with one item's own fields. `ids` holds the ids seen so far and gains this item's id. */
function fieldProblems(item: Item, i: number, ids: Set<string>): string[] {
  const problems: string[] = [];
  const id = typeof item.id === "string" ? item.id.trim() : "";
  if (!id) problems.push(`item ${i + 1} has no id`);
  else if (!ID.test(id)) problems.push(`item "${id}" has an id that is not 1-32 letters, digits, _ or -`);
  else if (ids.has(id)) problems.push(`item "${id}" repeats an id`);
  else ids.add(id);
  const label = id || i + 1;
  if (typeof item.what !== "string" || !item.what.trim()) problems.push(`item "${label}" has no what`);
  if (typeof item.done_when !== "string" || !item.done_when.trim()) problems.push(`item "${label}" has no done_when`);
  if (item.kind !== undefined && !KINDS.has(item.kind)) problems.push(`item "${label}" has an unknown kind`);
  if (item.kind_args !== undefined && (!item.kind_args || typeof item.kind_args !== "object")) {
    problems.push(`item "${label}" has kind_args that is not an object`);
  }
  if ((item.kind === "compare" || item.kind === "collect") && !item.kind_args?.criterion?.trim()) {
    problems.push(`item "${label}" of kind ${item.kind} requires kind_args.criterion`);
  }
  if (item.actor !== undefined && !ACTORS.has(item.actor)) problems.push(`item "${label}" has an unknown actor`);
  if (item.kind === "read" && item.actor !== "host") problems.push(`item "${label}" of kind read must use actor: host`);
  if (item.type !== undefined && !TYPES.has(item.type)) problems.push(`item "${label}" has an unknown type`);
  if (item.requires !== undefined && !Array.isArray(item.requires)) {
    problems.push(`item "${label}" has requires that is not an array`);
  }
  return problems;
}

/** Problems with the ids named in one item's `requires`, checked against all ids in the checklist. */
function requireProblems(item: Item, ids: Set<string>): string[] {
  const problems: string[] = [];
  for (const entry of item.requires ?? []) {
    if (typeof entry === "string") {
      if (!ids.has(entry)) problems.push(`item "${item.id}" requires an item "${entry}" that is not in the checklist`);
      else if (entry === item.id) problems.push(`item "${item.id}" requires itself`);
      continue;
    }
    if (!Array.isArray(entry)) {
      problems.push(`item "${item.id}" has a requirement that is neither an id nor a list of ids`);
      continue;
    }
    if (!entry.length) problems.push(`item "${item.id}" has an empty "or" requirement`);
    for (const id of entry) {
      if (typeof id !== "string" || !ids.has(id)) {
        problems.push(`item "${item.id}" requires an item "${String(id)}" that is not in the checklist`);
      } else if (id === item.id) {
        problems.push(`item "${item.id}" requires itself`);
      }
    }
  }
  return problems;
}

/** The first item whose walk through the requirements returns to itself. Every branch of an "or" is an edge. */
function cycleStart(items: Item[]): Item | undefined {
  const byId = new Map(items.map((item) => [item.id, item]));
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (done.has(id)) return false;
    visiting.add(id);
    const item = byId.get(id);
    for (const entry of item ? entries(item) : []) {
      for (const next of Array.isArray(entry) ? entry : [entry]) {
        if (visit(next)) return true;
      }
    }
    visiting.delete(id);
    done.add(id);
    return false;
  };
  return items.find((item) => visit(item.id));
}

/** Why the host agent's items cannot be used as written. Empty when they can. */
export function validateItems(items: Item[]): string[] {
  const problems: string[] = [];
  if (!Array.isArray(items)) return ["items must be an array"];
  if (items.length > MAX_ITEMS) problems.push(`${items.length} items is more than the limit of ${MAX_ITEMS}`);
  const ids = new Set<string>();
  for (const [i, item] of items.entries()) {
    if (!item || typeof item !== "object") {
      problems.push(`item ${i + 1} is not an object`);
      continue;
    }
    problems.push(...fieldProblems(item, i, ids));
  }
  for (const item of items) {
    if (!item || typeof item !== "object" || !Array.isArray(item.requires)) continue;
    problems.push(...requireProblems(item, ids));
  }
  if (problems.length) return problems;
  const cyclic = cycleStart(items);
  if (cyclic) problems.push(`item "${cyclic.id}" is in a cycle of requirements`);
  return problems;
}
