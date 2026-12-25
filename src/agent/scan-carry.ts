/** Which done marks and scan resume cursors of a checklist the next call keeps. */

import { isDeepStrictEqual } from "node:util";
import type { Item } from "../core/types.ts";

/** A compare or collect item: done once its scan reaches the end of the list. */
export const isScan = (item: Item): boolean => item.kind === "compare" || item.kind === "collect";

/** What a scan looks for. An item that names no criterion is looked for by what it says must become true. */
export const criterionOf = (item: Item): string => item.kind_args?.criterion?.trim() || item.what.trim();

/**
 * The scans whose saved progress or result still holds under the new items: the scan asks the same thing, and nothing
 * it comes after was added or changed (a filter to set first, say, means reading the list again).
 */
function sameScans(previous: Item[], next: Item[]): Set<string> {
  const before = new Map(previous.map((item) => [item.id, item]));
  const asks = (item: Item | undefined) =>
    item && [item.kind, item.kind_args, isScan(item) && criterionOf(item), item.requires];
  const same = new Set(
    next.filter((item) => isScan(item) && isDeepStrictEqual(asks(item), asks(before.get(item.id)))).map((i) => i.id),
  );
  const unchanged = (id: string) => {
    const item = next.find((one) => one.id === id);
    if (!item) return true;
    return isScan(item) ? same.has(id) : isDeepStrictEqual(item, before.get(id));
  };
  // A scan that is read again makes the scans after it read again too.
  for (let dropped = true; dropped; ) {
    dropped = false;
    for (const item of next) {
      if (same.has(item.id) && !(item.requires ?? []).flat().every(unchanged)) dropped = same.delete(item.id);
    }
  }
  return same;
}

/** The done ids that stay under a replaced checklist. */
export function carriedDone(done: string[], previous: Item[], next: Item[]): string[] {
  const scans = sameScans(previous, next);
  return done.filter((id) =>
    next.some(
      (item) =>
        item.id === id &&
        (isScan(item) ? scans.has(id) : item.type === "event" || item.actor === "human" || item.actor === "host"),
    ),
  );
}

/** The scan resume cursors that stay under a replaced checklist, or undefined when none remain. */
export function carriedScanResume(
  resume: Record<string, unknown> | undefined,
  previous: Item[],
  next: Item[],
): Record<string, unknown> | undefined {
  if (!resume) return undefined;
  const scans = sameScans(previous, next);
  const kept = Object.fromEntries(Object.entries(resume).filter(([id]) => scans.has(id)));
  return Object.keys(kept).length ? kept : undefined;
}

/** The done ids without the scans', which have to be read again. */
export const withoutScans = (done: string[], items: Item[]): string[] =>
  done.filter((id) => !items.some((item) => item.id === id && isScan(item)));
