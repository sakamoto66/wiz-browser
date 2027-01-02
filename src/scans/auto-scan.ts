/**
 * Deterministic Scan-before-Select & Scan-and-Collect module (0 Jev calls during traversal).
 * Handles static tables, ARIA tables, cards/lists, virtualized lists, infinite scroll,
 * "Show more" / "Load more" buttons, and multi-page pagination using Actor observe/fresh/act.
 */

import { type Actor, READ_ONLY } from "../agent/outcomes.ts";
import type { ScanPressGate } from "../agent/press-scan.ts";
import { sleep } from "../core/format.ts";
import type { Action, Plan, ScannedListSummary } from "../core/types.ts";
import {
  type ActStepResult,
  type ReadOnlyOutcome,
  type RefuseFn,
  roExtra,
  safeAct,
  scrollToTargetY,
} from "./auto-scan-pages.ts";
import {
  extractRowsScript,
  findLargerPageSizeSelect,
  findLowestAction,
  HAS_SCANNABLE_LIST_JS,
  type ScannedRow,
} from "./auto-scan-rows.ts";
import { type ScanResult, scanEntireList } from "./auto-scan-traverse.ts";
import { formatScannedList } from "./coverage.ts";

export { scanEntireList };

export interface SolveLowestResult extends ReadOnlyOutcome {
  ok: boolean;
  chosen: ScannedRow | null;
  scan: ScanResult;
}

export interface ReadListResult extends ReadOnlyOutcome {
  ok: boolean;
  list: ScannedListSummary | null;
  scan: ScanResult;
}

const LIST_GOAL_CUE_RE =
  /\b(all|every|list|how many|count|compare|cheapest|lowest|highest|most|least|top\s+\d+|under|below|above|between|range|filter|summarize|collect|extract)\b|すべて|全て|一覧|件数|何件|比較|最安|最高|抽出/i;

/** Checks if the current page already contains a scannable multi-item list (table, virtual list, or repeated card/grid). */
export async function hasScannableList(browser: Actor, goal?: string): Promise<boolean> {
  if (!browser.evaluate) return false;
  const info = (await browser.evaluate(HAS_SCANNABLE_LIST_JS)) as {
    count: number;
    hasPrices: boolean;
    hasStorage: boolean;
    hasVirtualBox: boolean;
    hasRepeatedCards?: boolean;
  } | null;
  if (!info) return false;
  if (info.hasPrices || info.hasStorage) {
    return info.count >= 3 || info.hasVirtualBox || Boolean(info.hasRepeatedCards);
  }
  return Boolean(info.hasRepeatedCards) && (goal === undefined || LIST_GOAL_CUE_RE.test(goal));
}

async function goAndScroll(
  browser: Actor,
  url: string,
  y: number,
  refuse: RefuseFn | null,
  gate?: ScanPressGate,
): Promise<ActStepResult> {
  const page = await browser.observe();
  if (url && page.url !== url && browser.goto) {
    await browser.goto(url);
    await sleep(80);
  }
  return await scrollToTargetY(browser, y, refuse, gate);
}

/** Solves "choose the plan with the lowest monthly price" deterministically over the full scanned list. */
export async function solveLowestPrice(
  browser: Actor,
  refuse: RefuseFn | null = null,
  goal = "",
  opts: { plan?: Plan | null; gate?: ScanPressGate } = {},
): Promise<SolveLowestResult> {
  const scan = await scanEntireList(browser, 15, refuse, { plan: opts.plan, goal, requiresAll: true, gate: opts.gate });
  if (scan.outcome === READ_ONLY) return { ok: false, chosen: null, scan, outcome: READ_ONLY, detail: scan.detail };
  if (!scan.complete) return { ok: false, chosen: null, scan };
  const nonFeatured = scan.rows.filter((r) => !r.inFeatured && r.price !== null);
  const pool = nonFeatured.length > 0 ? nonFeatured : scan.rows.filter((r) => r.price !== null);
  if (pool.length === 0) return { ok: false, chosen: null, scan };
  // A price that could not be read may be the lowest one.
  if (scan.rows.some((r) => r.priceUnread)) return { ok: false, chosen: null, scan };
  pool.sort((a, b) => (a.price ?? Number.POSITIVE_INFINITY) - (b.price ?? Number.POSITIVE_INFINITY));
  const best = pool[0];
  const scrollRes = await goAndScroll(browser, best.pageUrl, best.scrollY, refuse, opts.gate);
  if (!scrollRes.ok && scrollRes.outcome === READ_ONLY) return { ok: false, chosen: best, scan, ...roExtra(scrollRes) };
  const page = await browser.observe();
  // The browser may be on another list page, or another part of a virtual list: only the row itself is acted in.
  const shown = (await browser.evaluate?.(extractRowsScript({ nodesOf: best.key }))) as { rows: ScannedRow[] } | null;
  const row = shown?.rows.find((r) => r.key === best.key);
  const target = row && findLowestAction((page.actions ?? []) as Action[], row, goal);
  if (!target) return { ok: false, chosen: best, scan };
  const actRes = await safeAct(browser, page, target, null, refuse, opts.gate);
  return actRes.ok ? { ok: true, chosen: best, scan } : { ok: false, chosen: best, scan, ...roExtra(actRes) };
}

/**
 * Reads a collect list to its end and returns to its first page, choosing and sending nothing.
 * Rows are read without a price/storage metric (`requireMetric: false`): the host judges the
 * goal's conditions from each row's text, so a row must reach it even when it carries neither.
 */
export async function readCollectList(
  browser: Actor,
  refuse: RefuseFn | null = null,
  goal = "",
  opts: { plan?: Plan | null; gate?: ScanPressGate } = {},
): Promise<ScanResult> {
  const scan = await scanEntireList(browser, 15, refuse, {
    requireMetric: false,
    everyRow: true,
    plan: opts.plan,
    goal,
    requiresAll: true,
    gate: opts.gate,
  });
  if (scan.outcome === READ_ONLY || !scan.complete) return scan;
  const topRes = await goAndScroll(browser, scan.startUrl, 0, refuse, opts.gate);
  if (!topRes.ok && topRes.outcome === READ_ONLY) return { ...scan, outcome: READ_ONLY, detail: topRes.detail };
  return scan;
}

const READ_LIST_MAX_MS = 45_000;

/** Traverses an entire list without submitting or selecting anything, returning all deduplicated items. */
export async function readEntireList(
  browser: Actor,
  refuse: RefuseFn | null = null,
  maxMs = READ_LIST_MAX_MS,
  opts: { plan?: Plan | null; goal?: string; gate?: ScanPressGate } = {},
): Promise<ReadListResult> {
  const initial = await browser.observe();
  const bigger = findLargerPageSizeSelect(((initial.actions ?? []) as Action[]).filter((a) => !a.frame));
  if (bigger) {
    const res = await safeAct(browser, initial, bigger, null, refuse, opts.gate);
    if (res.ok) await sleep(150);
  }
  const scan = await scanEntireList(browser, 30, refuse, {
    requireMetric: false,
    maxRows: 500,
    maxMs,
    plan: opts.plan,
    goal: opts.goal ?? "",
    gate: opts.gate,
  });
  if (scan.outcome === READ_ONLY) return { ok: false, list: null, scan, outcome: READ_ONLY, detail: scan.detail };
  const topRes = await goAndScroll(browser, scan.startUrl, 0, refuse, opts.gate);
  if (!topRes.ok && topRes.outcome === READ_ONLY) return { ok: false, list: null, scan, ...roExtra(topRes) };
  if (!scan.rows.length) return { ok: false, list: null, scan };
  return {
    ok: true,
    list: formatScannedList(scan.rows, scan.complete, scan.pagesVisited, {
      reasons: scan.coverage.reasons,
      failed_details: scan.coverage.failed_details ?? [],
    }),
    scan,
  };
}
