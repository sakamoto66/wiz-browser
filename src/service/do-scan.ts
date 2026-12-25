/** The checklist's compare/collect items: the scan `browser_do` runs for them, its budgets, and its cross-check. */

import * as readonly from "../agent/readonly.ts";
import { criterionOf } from "../agent/scan-carry.ts";
import type { Driver } from "../browser/driver.ts";
import type { Recorder } from "../core/metrics.ts";
import type { Item, Page, Plan, Policy } from "../core/types.ts";
import { type Collector, collectAgain, collectScan, type RowReader } from "../scans/collect.ts";
import { type Comparer, compareScan } from "../scans/compare.ts";
import { loadMore } from "../scans/more.ts";
import type * as session from "../storage/session.ts";

/** Host-set scan budgets from `kind_args`, clamped to service ceilings; unset keeps the scan defaults. */
export function scanCaps(item: Item): { maxPages?: number; maxScrolls?: number } {
  const clamp = (value: number | undefined, ceiling: number) =>
    value === undefined || !Number.isFinite(value) ? undefined : Math.min(ceiling, Math.max(1, Math.floor(value)));
  return {
    maxPages: clamp(item.kind_args?.max_pages, 50),
    maxScrolls: clamp(item.kind_args?.max_scrolls, 300),
  };
}

/** The last currency amount in a row text (prices are usually the last column), if any. */
function rowAmount(text: string): number | undefined {
  const amounts = [
    ...text.matchAll(/(?:€|\$|£|USD|EUR)\s*(\d[\d,]*(?:\.\d+)?)|(\d[\d,]*(?:\.\d+)?)\s*(?:€|EUR|USD|dollars?)/gi),
  ];
  if (!amounts.length) return undefined;
  const last = amounts[amounts.length - 1];
  const raw = last[1] ?? last[2];
  const value = raw ? Number(raw.replace(/,/g, "")) : Number.NaN;
  return Number.isFinite(value) ? value : undefined;
}

/**
 * Cross-checks a compare scan's best entry against the rows a completed collect scan saw:
 * for a lowest/highest criterion over currency-priced rows, the best entry's amount must be
 * the extremum across all collected rows. Unparseable shapes are left unchecked.
 */
export function compareCrossCheck(
  criterion: string,
  best: string | null,
  rows: string[] | undefined,
  /** The id of a compare item that names no control for more: it saw only the page in view. */
  withoutMore?: string,
): { checked: boolean; ok: boolean; detail?: string } {
  const unchecked = { checked: false, ok: true };
  if (!best || !rows?.length) return unchecked;
  const direction = /lowest|cheapest|minimum|least|smallest/i.test(criterion)
    ? "lowest"
    : /highest|maximum|most|largest|greatest/i.test(criterion)
      ? "highest"
      : null;
  if (!direction) return unchecked;
  const valued = rows
    .map((row) => ({ row, value: rowAmount(row) }))
    .filter((entry): entry is { row: string; value: number } => entry.value !== undefined);
  if (valued.length < 2 || valued.length < rows.length / 2) return unchecked;
  const extremum =
    direction === "lowest"
      ? Math.min(...valued.map((entry) => entry.value))
      : Math.max(...valued.map((entry) => entry.value));
  const name = (best.split(" — ")[0] ?? best).replace(/^(choose|select|view|open)\s+/i, "").trim();
  const bestRow = valued.find((entry) => entry.row.includes(name));
  if (!name || !bestRow) return unchecked;
  if (bestRow.value === extremum) return { checked: true, ok: true };
  return {
    checked: true,
    ok: false,
    detail:
      `compare best "${name}" (${bestRow.value}) is not the ${direction} collected price (${extremum}) ` +
      `across ${rows.length} collected rows; replan the comparison or choose from the collected rows` +
      (withoutMore
        ? `; item "${withoutMore}" has no kind_args.more, so it compared only the page in view: name the control that shows the other pages`
        : ""),
  };
}

/**
 * A compare item that names no control for more items, after a collect item that names one, reads the same pages as
 * that collect: without it, it would compare only the page in view.
 */
export function withPagesOf(item: Item, items: Item[] = []): Item {
  if (item.kind !== "compare" || item.kind_args?.more) return item;
  const after = new Set((item.requires ?? []).flat());
  const collect = items.find((one) => after.has(one.id) && one.kind === "collect" && one.kind_args?.more);
  if (!collect) return item;
  const { more, max_pages } = collect.kind_args as NonNullable<Item["kind_args"]>;
  return { ...item, kind_args: { max_pages, ...item.kind_args, more } };
}

export async function runChecklistScan(
  state: session.State,
  driver: Driver,
  policy: Policy,
  recorder: Recorder,
  asked: Item,
): Promise<{ page: Page; completed: boolean; stopped?: string }> {
  const plan: Plan = state.plan;
  const item = withPagesOf(asked, plan.items);
  const ro = readonly.inForce(state);
  const refuse = ro ? (act: Parameters<typeof readonly.refusal>[0]) => readonly.refusal(act, ro) : null;
  const criterion = criterionOf(item);
  const more = item.kind_args?.more
    ? loadMore(
        driver,
        policy as unknown as Parameters<typeof loadMore>[1],
        plan,
        item.kind_args.more,
        recorder,
        plan.attempt ?? 1,
        refuse,
      )
    : null;
  const caps = scanCaps(item);
  const savedResume = (plan.scan_resume?.[item.id] ?? null) as {
    url?: string | null;
    y?: number;
    seen?: string[];
    items?: string[];
    matched?: number;
    best?: unknown;
  } | null;
  if (item.kind === "compare") {
    if (more) delete plan.collected_from; // It may press on to another page, or fail after pressing.
    const { compared, page } = await compareScan(driver, policy as unknown as Comparer, plan, criterion, recorder, {
      attempt: plan.attempt ?? 1,
      loadMore: more,
      maxPages: caps.maxPages,
      maxScrolls: caps.maxScrolls,
      resume: savedResume
        ? {
            url: savedResume.url ?? null,
            y: savedResume.y ?? 0,
            best: (savedResume.best as never) ?? null,
          }
        : null,
    });
    plan.compared = {
      criterion,
      best: compared.best,
      rounds: compared.rounds,
      stopped: compared.stopped,
      ...(compared.pages ? { pages: compared.pages } : {}),
    };
    if (compared.stopped === "bottom") {
      if (plan.scan_resume) delete plan.scan_resume[item.id];
    } else {
      plan.scan_resume = { ...(plan.scan_resume ?? {}), [item.id]: compared.resume ?? null };
    }
    state.page = page;
    const cross = compareCrossCheck(criterion, compared.best, plan.collected_rows, more ? undefined : item.id);
    return {
      page,
      completed: compared.stopped === "bottom" && cross.ok,
      stopped: compared.stopped,
      ...(cross.detail ? { detail: cross.detail } : {}),
    };
  }
  if (item.kind === "collect") {
    // Only a different condition over an untouched page: asking the same thing again means the list should be read.
    const from = plan.collected_from;
    const reusable =
      !savedResume &&
      from &&
      plan.collected_rows?.length &&
      from.criterion !== criterion &&
      // A control worded otherwise may find a page the earlier scan did not.
      (!item.kind_args?.more || item.kind_args.more === from.more) &&
      from.actions === state.history.length;
    delete plan.collected_from; // Kept again only by a scan that finishes.
    const again = reusable
      ? await collectAgain(driver as RowReader, policy as unknown as Collector, plan, criterion, recorder, {
          url: from.url,
          height: from.height,
          rows: plan.collected_rows ?? [],
        })
      : null;
    const { collected, page } =
      again ??
      (await collectScan(driver, policy as unknown as Collector, plan, criterion, recorder, {
        attempt: plan.attempt ?? 1,
        loadMore: more,
        maxPages: caps.maxPages,
        maxScrolls: caps.maxScrolls,
        resume: savedResume
          ? {
              url: savedResume.url ?? null,
              y: savedResume.y ?? 0,
              seen: savedResume.seen ?? [],
              items: savedResume.items ?? [],
              matched: savedResume.matched ?? 0,
            }
          : null,
      }));
    plan.collected = {
      criterion,
      items: collected.items,
      matched: collected.matched,
      seen: collected.seen,
      rounds: collected.rounds,
      stopped: collected.stopped,
      ...(collected.pages ? { pages: collected.pages } : {}),
    };
    if (collected.stopped === "bottom") {
      if (plan.scan_resume) delete plan.scan_resume[item.id];
      if (collected.seenRows && collected.seenRows.length <= 1000) {
        plan.collected_rows = collected.seenRows;
        // Rows of later pages cannot be checked from the first one, so a paged scan is always read again.
        if (collected.pages) delete plan.collected_from;
        else {
          const at = { url: page.url, height: page.scroll.height, actions: state.history.length };
          plan.collected_from = { ...at, criterion, more: item.kind_args?.more ?? null };
        }
      } else delete plan.collected_from;
    } else {
      plan.scan_resume = { ...(plan.scan_resume ?? {}), [item.id]: collected.resume ?? null };
    }
    state.page = page;
    return { page, completed: collected.stopped === "bottom", stopped: collected.stopped };
  }
  return { page: state.page, completed: true };
}
