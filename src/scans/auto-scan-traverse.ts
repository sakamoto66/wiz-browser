/** Traverses a whole list page by page (scroll, load-more, next) and reports its Coverage. */

import { type Actor, READ_ONLY } from "../agent/outcomes.ts";
import type { ScanPressGate } from "../agent/press-scan.ts";
import { sleep } from "../core/format.ts";
import type { Coverage, Plan } from "../core/types.ts";
import {
  type ActStepResult,
  findAct,
  isMarkedOff,
  LIST_SIZE_JS,
  ownClick,
  type ReadOnlyOutcome,
  type RefuseFn,
  readListPage,
  safeAct,
  scrollAct,
  scrollToTargetY,
  waitForPageTurn,
} from "./auto-scan-pages.ts";
import { extractRowsScript, type RowsOptions, type ScannedRow } from "./auto-scan-rows.ts";
import { buildCoverage, endEvidence, markUnresponsive, saveCoverage, wasUnresponsive } from "./coverage.ts";
import { type PagerFacts, readPagerFacts, resetInnerScroll, scrollInnerBox } from "./pager-facts.ts";

export interface ScanResult extends ReadOnlyOutcome {
  rows: ScannedRow[];
  pagesVisited: number;
  scrollSteps: number;
  loadMoreClicks: number;
  startUrl: string;
  /** True only when every page was read to its end and no row was left out; nothing is pressed on a partial list. */
  complete: boolean;
  coverage: Coverage;
}
/** The words that name a next-page control in `auto-scan`: English, plus the Japanese forms. */
const NEXT_PAGE_RE = /^(?:(?:page\s+)?next(?:\s+page)?|次のページ|次へ|次)(?:\s*[→>»›])?$/i;
const LOAD_MORE_RE = /^(show more|load more|view more|もっと見る|さらに表示)/i;
/** How long a pressed load-more control may take to add rows before it counts as unresponsive. */
const LOAD_MORE_WAIT_MS = 3000;
/** While the control stays off or loading after the press, the wait may stretch to this. */
const LOAD_MORE_EXTENDED_MS = 10_000;
export interface ScanEntireListOptions extends Pick<RowsOptions, "everyRow"> {
  requireMetric?: boolean;
  maxRows?: number;
  maxMs?: number;
  /** Kept on the plan by URL and goal, so a later scan does not press dead controls again. */
  plan?: Plan | null;
  goal?: string;
  /** The purpose needs every row (lowest-price choice, collect). */
  requiresAll?: boolean;
  /** Test seam for the load-more growth wait. */
  loadMoreWaitMs?: number;
  gate?: ScanPressGate;
}

/** Deterministically traverses all rows across scrolls, virtualized lists, load-more buttons, and pagination. */
export async function scanEntireList(
  browser: Actor,
  maxPages = 15,
  refuse: RefuseFn | null = null,
  options: ScanEntireListOptions = {},
): Promise<ScanResult> {
  const rowsByKey = new Map<string, ScannedRow>();
  const goal = options.goal ?? "";
  const noneCoverage = buildCoverage({ pages: 0, rows: 0, reasons: ["read_failed"] });
  const none = {
    rows: [],
    pagesVisited: 0,
    scrollSteps: 0,
    loadMoreClicks: 0,
    startUrl: "",
    complete: false,
    coverage: noneCoverage,
  };
  if (!browser.evaluate) return none;
  const deadline = options.maxMs ? Date.now() + options.maxMs : 0;
  const visitedPageSignatures = new Set<string>();
  const startUrl = String((await browser.observe()).url ?? "");
  let pagesVisited = 0;
  let scrollSteps = 0;
  let loadMoreClicks = 0;
  let evidence = false; // End-of-list evidence was found; without it `complete` stays false.
  let arrivedViaNext = false;
  let leftOut = false; // A row was seen but not read.
  let unreadableRows = 0;
  let statedTotal: number | undefined;
  const reasons = new Set<import("../core/types.ts").CoverageReason>();
  const finish = (outcome?: typeof READ_ONLY, detail?: string): ScanResult => {
    const rs = new Set(reasons);
    if (leftOut || unreadableRows > 0) rs.add("row_unreadable");
    if (outcome === READ_ONLY) rs.add("read_only");
    if (statedTotal !== undefined && statedTotal !== rowsByKey.size) rs.add("total_mismatch");
    if (!evidence && rs.size === 0) rs.add("read_failed");
    const coverage = buildCoverage({
      reasons: [...rs],
      pages: pagesVisited,
      rows: rowsByKey.size,
      ...(statedTotal !== undefined ? { stated_total: statedTotal } : {}),
      ...(unreadableRows > 0 ? { unreadable_rows: unreadableRows } : {}),
      featured_rows: [...rowsByKey.values()].filter((r) => r.inFeatured).length,
    });
    coverage.complete = evidence && rs.size === 0;
    saveCoverage(options.plan, startUrl, goal, coverage, options.requiresAll);
    return {
      rows: [...rowsByKey.values()],
      pagesVisited,
      scrollSteps,
      loadMoreClicks,
      startUrl,
      complete: coverage.complete,
      coverage,
      ...(outcome ? { outcome } : {}),
      ...(detail ? { detail } : {}),
    };
  };
  const finishRes = (r: ActStepResult) =>
    finish(r.ok || r.outcome !== READ_ONLY ? undefined : READ_ONLY, r.ok ? undefined : r.detail);
  const extractJs = extractRowsScript({ ...options, requireMetric: options.requireMetric ?? true });
  const unreadPager = () => reasons.add("read_failed");

  /** Waits for a pressed load-more control to add rows; while it stays off or loading, up to the extended cap from the press. */
  const waitForLoadMoreGrowth = async (
    beforeSize: number,
    beforeSnapRows: number,
  ): Promise<"grew" | "unchanged" | "out_of_time"> => {
    const baseWait = options.loadMoreWaitMs ?? LOAD_MORE_WAIT_MS;
    const pressedAt = Date.now();
    const extendedLimit = pressedAt + (options.loadMoreWaitMs ? baseWait * 3 : LOAD_MORE_EXTENDED_MS);
    let limit = pressedAt + baseWait;
    while (Date.now() < limit) {
      await sleep(120);
      const snap = (await browser.evaluate?.(extractJs)) as { rows?: ScannedRow[] } | null;
      for (const r of snap?.rows ?? []) if (!rowsByKey.has(r.key)) rowsByKey.set(r.key, r);
      if (rowsByKey.size > beforeSize || (snap?.rows?.length ?? 0) > beforeSnapRows) return "grew";
      const factsNow = await readPagerFacts(browser, unreadPager);
      if (factsNow?.loadMoreDisabled) limit = Math.max(limit, extendedLimit);
      if (deadline && Date.now() >= deadline) return "out_of_time";
    }
    return "unchanged";
  };

  for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
    if (deadline && Date.now() >= deadline) {
      reasons.add("time_limit");
      break;
    }
    pagesVisited += 1;
    const topRes = await scrollToTargetY(browser, 0, refuse, options.gate);
    if (!topRes.ok && topRes.outcome === READ_ONLY) return finishRes(topRes);
    const reset = await resetInnerScroll(browser);
    if (reset?.found && !reset.atTop) reasons.add("not_from_start");
    if (pageIdx === 0) {
      const startFacts = await readPagerFacts(browser, unreadPager);
      if (startFacts) {
        if (startFacts.statedTotal !== null) statedTotal = startFacts.statedTotal;
        const notFromStart =
          startFacts.currentPage !== null
            ? startFacts.currentPage !== 1
            : startFacts.hasPrev && !startFacts.prevDisabled;
        if (notFromStart) reasons.add("not_from_start");
      }
    }
    const { sig } = await readListPage(browser, extractJs);
    if (visitedPageSignatures.has(sig)) {
      evidence = true; // Next went round to a page already read.
      pagesVisited -= 1;
      break;
    }
    visitedPageSignatures.add(sig);

    let sameBottomCount = 0;
    let reachedEnd = false;
    let endDisabled = false; // A load-more control that was already off before any press.
    let stopScan = false;
    let hitDeadline = false;
    let hitReadFailed = false;
    let lastFacts: PagerFacts | null = null;
    for (let s = 0; s < 120; s++) {
      if (deadline && Date.now() >= deadline) {
        hitDeadline = true;
        break;
      }
      const page = await browser.observe();
      const snap = (await browser.evaluate(extractJs)) as {
        rows: ScannedRow[];
        leftOut: boolean;
        leftOutCount?: number;
        scrollY: number;
        scrollHeight: number;
        innerHeight: number;
      } | null;
      if (!snap) {
        hitReadFailed = true;
        break;
      }
      leftOut ||= snap.leftOut;
      unreadableRows = Math.max(unreadableRows, snap.leftOutCount ?? (snap.leftOut ? 1 : 0));
      const known = rowsByKey.size;
      for (const r of snap.rows) if (!rowsByKey.has(r.key)) rowsByKey.set(r.key, r);
      if (rowsByKey.size > known) sameBottomCount = 0; // More rows arrived: the end is not reached yet.

      lastFacts = await readPagerFacts(browser, unreadPager);
      if (lastFacts?.statedTotal !== null && lastFacts?.statedTotal !== undefined) {
        statedTotal = lastFacts.statedTotal;
      }
      if (lastFacts?.innerScroll.found && !lastFacts.innerScroll.atBottom) {
        await scrollInnerBox(browser);
        await sleep(45);
        continue;
      }

      if (snap.scrollY + snap.innerHeight >= snap.scrollHeight - 4) {
        const moreAction = findAct(page, (a) => ownClick(a, LOAD_MORE_RE));
        if (moreAction) {
          const moreLabel = String(moreAction.label ?? "").trim();
          if (wasUnresponsive(options.plan, startUrl, goal, moreLabel)) {
            reasons.add("next_unresponsive");
            stopScan = true;
            break;
          }
          if (await isMarkedOff(browser, moreAction)) {
            endDisabled = true;
            reachedEnd = true;
            break;
          }
          const beforeSize = rowsByKey.size;
          const clickRes = await safeAct(browser, page, moreAction, null, refuse, options.gate);
          if (!clickRes.ok && !clickRes.stale) return finishRes(clickRes);
          if (!clickRes.ok) continue;
          loadMoreClicks += 1;
          const growth = await waitForLoadMoreGrowth(beforeSize, snap.rows.length);
          // The budget ran out mid-wait: that says nothing about the control, so it is not marked.
          if (growth === "out_of_time") {
            hitDeadline = true;
            break;
          }
          if (growth === "unchanged") {
            markUnresponsive(options.plan, startUrl, goal, moreLabel);
            reasons.add("next_unresponsive");
            stopScan = true;
            break;
          }
          sameBottomCount = 0;
          continue;
        }
        if (lastFacts?.hasLoadMore && lastFacts.loadMoreDisabled) {
          endDisabled = true;
          reachedEnd = true;
          break;
        }
        const beforeWait = (await browser.evaluate(LIST_SIZE_JS)) as { h: number; rows: number } | null;
        await sleep(260);
        const afterWait = (await browser.evaluate(LIST_SIZE_JS)) as { h: number; rows: number } | null;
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
      const scrollRes = await safeAct(browser, page, scrollAct(delta), null, refuse, options.gate);
      if (!scrollRes.ok && !scrollRes.stale) return finishRes(scrollRes);
      scrollSteps += 1;
      await sleep(45);
    }

    if (stopScan) break;
    if (hitDeadline) {
      reasons.add("time_limit");
      break;
    }
    if (hitReadFailed) {
      reasons.add("read_failed");
      break;
    }
    if (!reachedEnd) {
      reasons.add(deadline && Date.now() >= deadline ? "time_limit" : "scroll_limit");
      break;
    }
    if (lastFacts?.innerScroll.found && !lastFacts.innerScroll.atBottom) {
      reasons.add("scroll_limit");
      break;
    }

    const pageNow = await browser.observe();
    const nextAction = findAct(pageNow, (a) => ownClick(a, NEXT_PAGE_RE));
    const factsEnd = (await readPagerFacts(browser, unreadPager)) ?? lastFacts;
    if (factsEnd?.statedTotal !== null && factsEnd?.statedTotal !== undefined) {
      statedTotal = factsEnd.statedTotal;
    }
    let kind: string | null = null;
    if (endDisabled) kind = "disabled";
    else if (factsEnd) kind = endEvidence(factsEnd, { arrivedViaNext, rowsCount: rowsByKey.size });
    else if (!nextAction) kind = "no_parts";
    // A pressable next overrides the evidence, except where the list's own pager visibly ended (that one is other).
    const pagerEnded = kind === "numbered_last" || (kind === "disappeared" && factsEnd?.hasPrev);
    if (kind && !pagerEnded && nextAction && !(await isMarkedOff(browser, nextAction))) kind = null;
    if (kind) {
      evidence = true;
      break;
    }

    if (!nextAction) {
      reasons.add(
        factsEnd?.statedTotal !== null && factsEnd?.statedTotal !== undefined && factsEnd.statedTotal !== rowsByKey.size
          ? "total_mismatch"
          : "pager_unrecognized",
      );
      break;
    }
    if (options.maxRows !== undefined && rowsByKey.size >= options.maxRows) {
      reasons.add("row_limit");
      break;
    }
    if (pageIdx >= maxPages - 1) {
      reasons.add("page_limit");
      break;
    }
    if (deadline && Date.now() >= deadline) {
      reasons.add("time_limit");
      break;
    }
    const nextLabel = String(nextAction.label ?? "").trim();
    if (wasUnresponsive(options.plan, startUrl, goal, nextLabel)) {
      reasons.add("next_unresponsive");
      break;
    }
    if (await isMarkedOff(browser, nextAction)) {
      evidence = true; // Marked off before the press: this is the last page.
      break;
    }
    const before = await readListPage(browser, extractJs);
    const nextRes = await safeAct(browser, pageNow, nextAction, null, refuse, options.gate);
    if (!nextRes.ok) return finishRes(nextRes);
    // A list that never changes was not read to its end. Next is not pressed again.
    if (!(await waitForPageTurn(browser, extractJs, before))) {
      reasons.add("next_unresponsive");
      markUnresponsive(options.plan, startUrl, goal, nextLabel);
      break;
    }
    arrivedViaNext = true;
  }
  return finish();
}
