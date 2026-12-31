/**
 * Deterministic Scan-before-Select & Scan-and-Collect module (0 Jev calls during traversal).
 * Handles static tables, ARIA tables, cards/lists, virtualized lists, infinite scroll,
 * "Show more" / "Load more" buttons, and multi-page pagination using Actor observe/fresh/act.
 */

import { type Actor, READ_ONLY } from "../agent/outcomes.ts";
import { becameOther } from "../browser/freshness.ts";
import { sleep } from "../core/format.ts";
import type { Action, Page, ScannedListSummary } from "../core/types.ts";
import { StalePage } from "../core/types.ts";
import { findAct, isMarkedOff, readListPage, waitForPageTurn } from "./auto-scan-pages.ts";
import {
  extractRowsScript,
  filterCollectMatches,
  findLargerPageSizeSelect,
  findLowestAction,
  formatScannedList,
  HAS_SCANNABLE_LIST_JS,
  type ScannedRow,
} from "./auto-scan-rows.ts";

export type RefuseFn = (action: Action) => string | null;

interface ReadOnlyOutcome {
  outcome?: typeof READ_ONLY;
  detail?: string;
}

export interface ScanResult extends ReadOnlyOutcome {
  rows: ScannedRow[];
  pagesVisited: number;
  scrollSteps: number;
  loadMoreClicks: number;
  startUrl: string;
  /** True only when every page was read to its end and no row was left out; nothing is pressed on a partial list. */
  complete: boolean;
}

export interface SolveLowestResult extends ReadOnlyOutcome {
  ok: boolean;
  chosen: ScannedRow | null;
  scan: ScanResult;
}

export interface SolveCollectResult extends ReadOnlyOutcome {
  ok: boolean;
  matches: string[];
  scan: ScanResult;
}

export interface ReadListResult extends ReadOnlyOutcome {
  ok: boolean;
  list: ScannedListSummary | null;
  scan: ScanResult;
}

// The rows are read from the main page only, so a control inside a frame (an embedded widget) never pages them.
const ownClick = (a: Action, name: RegExp): boolean =>
  !a.frame && a.kind === "click" && name.test(String(a.label ?? "").trim());

const scrollAct = (delta: number): Action => ({ id: "scroll", kind: "scroll", label: "Scroll", delta, scan: true });
type ActStepResult = { ok: true } | ({ ok: false; stale?: boolean } & ReadOnlyOutcome);

const roExtra = (res: ActStepResult): ReadOnlyOutcome =>
  !res.ok && res.outcome === READ_ONLY ? { outcome: READ_ONLY, detail: res.detail } : {};

const roFail = (reason: string): ActStepResult => ({ ok: false, outcome: READ_ONLY, detail: `read-only: ${reason}` });

async function runFreshAct(browser: Actor, page: Page, action: Action, text: string | null): Promise<ActStepResult> {
  if (!(await browser.fresh(page, action))) return { ok: false, stale: true };
  try {
    await browser.act(action, page, text);
    return { ok: true };
  } catch (error) {
    if (error instanceof StalePage) return { ok: false, stale: true };
    throw error;
  }
}

/** Executes an action strictly through observe -> refuse -> fresh -> act (revealing offscreen controls first). */
async function safeAct(
  browser: Actor,
  observed: Page,
  target: Action,
  text: string | null,
  refuse: RefuseFn | null | undefined,
): Promise<ActStepResult> {
  const refusedInitial = refuse?.(target) ?? null;
  if (refusedInitial) return roFail(refusedInitial);
  let page = observed;
  let action = target;
  if (target.offscreen && Number.isInteger(target.node) && target.kind !== "scroll" && target.kind !== "reveal") {
    const reveal: Action = { kind: "reveal", node: target.node, label: target.label };
    const refusedReveal = refuse?.(reveal) ?? null;
    if (refusedReveal) return roFail(refusedReveal);
    const revRes = await runFreshAct(browser, page, reveal, null);
    if (!revRes.ok) return revRes;
    page = await browser.observe();
    const refound = findAct(
      page,
      (a) => a.node === target.node && a.kind === target.kind && (a.value ?? null) === (target.value ?? null),
    );
    if (!refound || becameOther(target, observed, refound, page)) return { ok: false, stale: true };
    const refusedRefound = refuse?.(refound) ?? null;
    if (refusedRefound) return roFail(refusedRefound);
    action = refound;
  }
  return await runFreshAct(browser, page, action, text);
}

async function scrollToTargetY(browser: Actor, targetY: number, refuse?: RefuseFn | null): Promise<ActStepResult> {
  for (let i = 0; i < 6; i++) {
    const page = await browser.observe();
    const currentY = Number(page.scroll?.y ?? 0);
    const delta = Math.round(targetY - currentY);
    if (Math.abs(delta) <= 24) return { ok: true };
    const res = await safeAct(browser, page, scrollAct(delta), null, refuse);
    if (!res.ok) return res;
    if (Number((await browser.observe()).scroll?.y ?? 0) === currentY) return { ok: true };
  }
  return { ok: true };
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

/** Deterministically traverses all rows across scrolls, virtualized lists, load-more buttons, and pagination. */
export async function scanEntireList(
  browser: Actor,
  maxPages = 15,
  refuse: RefuseFn | null = null,
  options: { requireMetric?: boolean; maxRows?: number; maxMs?: number } = {},
): Promise<ScanResult> {
  const rowsByKey = new Map<string, ScannedRow>();
  const none = { rows: [], pagesVisited: 0, scrollSteps: 0, loadMoreClicks: 0, startUrl: "", complete: false };
  if (!browser.evaluate) return none;
  const deadline = options.maxMs ? Date.now() + options.maxMs : 0;
  const visitedPageSignatures = new Set<string>();
  const startUrl = String((await browser.observe()).url ?? "");
  let pagesVisited = 0;
  let scrollSteps = 0;
  let loadMoreClicks = 0;
  let complete = false;
  let leftOut = false; // A row was seen but not read.
  const finish = (outcome?: typeof READ_ONLY, detail?: string): ScanResult => ({
    rows: [...rowsByKey.values()],
    pagesVisited,
    scrollSteps,
    loadMoreClicks,
    startUrl,
    complete: complete && !leftOut,
    ...(outcome ? { outcome, detail } : {}),
  });
  const finishRes = (r: ActStepResult) =>
    finish(r.ok || r.outcome !== READ_ONLY ? undefined : READ_ONLY, r.ok ? undefined : r.detail);
  const extractJs = extractRowsScript({ requireMetric: options.requireMetric ?? true });
  const AFTER_WAIT_JS = `({ h: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight), rows: document.querySelectorAll('table tr, [role="row"], article, .card, .item, [role="listitem"], main li').length })`;

  for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
    if (deadline && Date.now() >= deadline) break;
    pagesVisited += 1;
    const topRes = await scrollToTargetY(browser, 0, refuse);
    if (!topRes.ok && topRes.outcome === READ_ONLY) return finishRes(topRes);
    const { sig } = await readListPage(browser, extractJs);
    if (visitedPageSignatures.has(sig)) {
      complete = true; // Next went round to a page already read.
      pagesVisited -= 1;
      break;
    }
    visitedPageSignatures.add(sig);

    let sameBottomCount = 0;
    let reachedEnd = false;
    for (let s = 0; s < 120; s++) {
      if (deadline && Date.now() >= deadline) break;
      const page = await browser.observe();
      const snap = (await browser.evaluate(extractJs)) as {
        rows: ScannedRow[];
        leftOut: boolean;
        scrollY: number;
        scrollHeight: number;
        innerHeight: number;
      } | null;
      if (!snap) break;
      leftOut ||= snap.leftOut;
      const known = rowsByKey.size;
      for (const r of snap.rows) if (!rowsByKey.has(r.key)) rowsByKey.set(r.key, r);
      if (rowsByKey.size > known) sameBottomCount = 0; // More rows arrived: the end is not reached yet.

      if (snap.scrollY + snap.innerHeight >= snap.scrollHeight - 4) {
        const moreAction = findAct(page, (a) => ownClick(a, /^(show more|load more|view more)/i));
        if (moreAction) {
          const clickRes = await safeAct(browser, page, moreAction, null, refuse);
          if (!clickRes.ok && !clickRes.stale) return finishRes(clickRes);
          if (!clickRes.ok) continue;
          loadMoreClicks += 1;
          sameBottomCount = 0;
          await sleep(80);
          continue;
        }
        const beforeWait = (await browser.evaluate(AFTER_WAIT_JS)) as { h: number; rows: number } | null;
        await sleep(260);
        const afterWait = (await browser.evaluate(AFTER_WAIT_JS)) as { h: number; rows: number } | null;
        if (
          afterWait &&
          (afterWait.h > snap.scrollHeight + 4 || (beforeWait !== null && afterWait.rows > beforeWait.rows))
        ) {
          sameBottomCount = 0;
          continue;
        }
        reachedEnd = ++sameBottomCount >= 3;
        if (reachedEnd) break;
      }

      const delta = Math.max(320, Math.floor(snap.innerHeight * 0.7));
      const scrollRes = await safeAct(browser, page, scrollAct(delta), null, refuse);
      if (!scrollRes.ok && !scrollRes.stale) return finishRes(scrollRes);
      scrollSteps += 1;
      await sleep(45);
    }

    if (!reachedEnd) break;
    const pageNow = await browser.observe();
    const nextAction = findAct(pageNow, (a) => ownClick(a, /^(?:page\s+)?next(\s+page)?(\s*[→>»›])?$/i));
    complete = !nextAction;
    if (!nextAction || (options.maxRows !== undefined && rowsByKey.size >= options.maxRows)) break;
    const before = await readListPage(browser, extractJs);
    const offBefore = await isMarkedOff(browser, nextAction);
    const nextRes = await safeAct(browser, pageNow, nextAction, null, refuse);
    if (!nextRes.ok) return finishRes(nextRes);
    // A list that never changes was not read to its end. Next is not pressed again.
    if (!(await waitForPageTurn(browser, extractJs, before))) {
      // Marked off before the press and still so: this was the last page. Marked off only after the press is how a
      // page that is still loading looks.
      complete = offBefore && (await isMarkedOff(browser, nextAction));
      break;
    }
  }
  return finish();
}

async function goAndScroll(browser: Actor, url: string, y: number, refuse: RefuseFn | null): Promise<ActStepResult> {
  const page = await browser.observe();
  if (url && page.url !== url && browser.goto) {
    await browser.goto(url);
    await sleep(80);
  }
  return await scrollToTargetY(browser, y, refuse);
}

/** Solves "choose the plan with the lowest monthly price" deterministically over the full scanned list. */
export async function solveLowestPrice(
  browser: Actor,
  refuse: RefuseFn | null = null,
  goal = "",
): Promise<SolveLowestResult> {
  const scan = await scanEntireList(browser, 15, refuse);
  if (scan.outcome === READ_ONLY) return { ok: false, chosen: null, scan, outcome: READ_ONLY, detail: scan.detail };
  if (!scan.complete) return { ok: false, chosen: null, scan };
  const nonFeatured = scan.rows.filter((r) => !r.inFeatured && r.price !== null);
  const pool = nonFeatured.length > 0 ? nonFeatured : scan.rows.filter((r) => r.price !== null);
  if (pool.length === 0) return { ok: false, chosen: null, scan };
  // A price that could not be read may be the lowest one.
  if (scan.rows.some((r) => r.priceUnread)) return { ok: false, chosen: null, scan };
  pool.sort((a, b) => (a.price ?? Number.POSITIVE_INFINITY) - (b.price ?? Number.POSITIVE_INFINITY));
  const best = pool[0];
  const scrollRes = await goAndScroll(browser, best.pageUrl, best.scrollY, refuse);
  if (!scrollRes.ok && scrollRes.outcome === READ_ONLY) return { ok: false, chosen: best, scan, ...roExtra(scrollRes) };
  const page = await browser.observe();
  // The browser may be on another list page, or another part of a virtual list: only the row itself is acted in.
  const shown = (await browser.evaluate?.(extractRowsScript({ nodesOf: best.key }))) as { rows: ScannedRow[] } | null;
  const row = shown?.rows.find((r) => r.key === best.key);
  const target = row && findLowestAction((page.actions ?? []) as Action[], row, goal);
  if (!target) return { ok: false, chosen: best, scan };
  const actRes = await safeAct(browser, page, target, null, refuse);
  return actRes.ok ? { ok: true, chosen: best, scan } : { ok: false, chosen: best, scan, ...roExtra(actRes) };
}

/** Deterministically filters collected rows based on storage + price criteria; other conditions match nothing. */
export async function solveCollectList(
  browser: Actor,
  goal: string,
  refuse: RefuseFn | null = null,
): Promise<SolveCollectResult> {
  const scan = await scanEntireList(browser, 15, refuse);
  if (scan.outcome === READ_ONLY) return { ok: false, matches: [], scan, outcome: READ_ONLY, detail: scan.detail };
  if (!scan.complete || scan.rows.some((r) => r.priceUnread)) return { ok: false, matches: [], scan };
  const nonFeatured = scan.rows.filter((r) => !r.inFeatured);
  const matches = filterCollectMatches(nonFeatured.length ? nonFeatured : scan.rows, goal);
  const topRes = await goAndScroll(browser, scan.startUrl, 0, refuse);
  if (!topRes.ok && topRes.outcome === READ_ONLY) return { ok: false, matches, scan, ...roExtra(topRes) };

  const page = await browser.observe();
  const isSubmit = (a: Action) => a.kind === "click" && /submit|send/i.test(String(a.label ?? ""));
  const input = findAct(page, (a) => a.kind === "fill");
  // An empty answer is never sent: no match can also mean the condition was not understood.
  if (!matches.length || !input || !findAct(page, isSubmit)) return { ok: false, matches, scan };
  const fillRes = await safeAct(browser, page, input, matches.join(", "), refuse);
  if (!fillRes.ok) return { ok: false, matches, scan, ...roExtra(fillRes) };

  const page2 = await browser.observe();
  const submit = findAct(page2, isSubmit);
  if (!submit) return { ok: false, matches, scan };
  const submitRes = await safeAct(browser, page2, submit, null, refuse);
  return submitRes.ok ? { ok: true, matches, scan } : { ok: false, matches, scan, ...roExtra(submitRes) };
}

const READ_LIST_MAX_MS = 45_000;

/** Traverses an entire list without submitting or selecting anything, returning all deduplicated items. */
export async function readEntireList(
  browser: Actor,
  refuse: RefuseFn | null = null,
  maxMs = READ_LIST_MAX_MS,
): Promise<ReadListResult> {
  const initial = await browser.observe();
  const bigger = findLargerPageSizeSelect(((initial.actions ?? []) as Action[]).filter((a) => !a.frame));
  if (bigger) {
    const res = await safeAct(browser, initial, bigger, null, refuse);
    if (res.ok) await sleep(150);
  }
  const scan = await scanEntireList(browser, 30, refuse, { requireMetric: false, maxRows: 500, maxMs });
  if (scan.outcome === READ_ONLY) return { ok: false, list: null, scan, outcome: READ_ONLY, detail: scan.detail };
  const topRes = await goAndScroll(browser, scan.startUrl, 0, refuse);
  if (!topRes.ok && topRes.outcome === READ_ONLY) return { ok: false, list: null, scan, ...roExtra(topRes) };
  if (!scan.rows.length) return { ok: false, list: null, scan };
  return { ok: true, list: formatScannedList(scan.rows, scan.complete, scan.pagesVisited), scan };
}
