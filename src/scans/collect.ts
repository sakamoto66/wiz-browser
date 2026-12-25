/**
 * Collect while scrolling: find every item of a list longer than the screen that meets Claude's condition.
 */

import type { Actor } from "../agent/outcomes.ts";
import type { Recorder } from "../core/metrics.ts";
import type { ModelCall, Page, Plan } from "../core/types.ts";
import { type LoadMore, MAX_PAGES, MAX_SCROLLS, type ScanStop, scanList, scroll } from "./list-scanner.ts";

/** Items shown to Claude; the count of all matches is kept beyond it. */
export const MAX_COLLECTED = 100;
/** Items asked about in one Jev request. */
const BATCH = 40;
/** Jev requests under way at once. */
const PARALLEL = 5;

export const MATCH = "MATCH";
export const NO = "NO";

export interface Row {
  key: string;
  text: string;
}

export interface Collected {
  criterion: string;
  /** The matching items, at most MAX_COLLECTED. */
  items: string[];
  matched: number;
  seen: number;
  rounds: number;
  stopped: ScanStop;
  pages?: number;
  /** Every distinct row text seen during the scan (for cross-checks by the service layer). */
  seenRows?: string[];
  /** Continuation state when the scan stopped short of the end of the list. */
  resume?: CollectResume;
}

/** Progress of an unfinished collect scan, persisted by the caller to resume without re-asking seen rows. */
export interface CollectResume {
  url: string | null;
  y: number;
  seen: string[];
  items: string[];
  matched: number;
}

export interface Collector {
  calls: ModelCall[];
  /** Returns the keys of the rows that meet the condition. */
  collect(page: Page, plan: Plan, criterion: string, rows: Row[]): Promise<Set<string>>;
}

/** What collectScan needs from the browser beyond the Actor: the items in view. */
export interface RowReader extends Actor {
  rows(knownSigs?: string[]): Promise<string[]>;
  /** The items in view and those already loaded right after them, with how far down they reach. */
  rowsAhead?(knownSigs?: string[]): Promise<{ rows: string[]; reach: number }>;
  /** Signatures of the main list(s) on the current page, carried onto shorter later pages. */
  mainListSigs?(): Promise<string[]>;
}

/** The rows that meet the condition, in the order given. */
async function matching(
  collector: Collector,
  page: Page,
  plan: Plan,
  criterion: string,
  texts: string[],
  recorder: Recorder,
): Promise<string[]> {
  const batches: Row[][] = [];
  for (let start = 0; start < texts.length; start += BATCH) {
    batches.push(texts.slice(start, start + BATCH).map((text, i) => ({ key: String(start + i + 1), text })));
  }
  const found: string[] = [];
  for (let at = 0; at < batches.length; at += PARALLEL) {
    const group = batches.slice(at, at + PARALLEL);
    const answers = await Promise.all(group.map((rows) => collector.collect(page, plan, criterion, rows)));
    recorder.flushCalls(collector);
    group.forEach((rows, i) => {
      for (const row of rows) if (answers[i].has(row.key)) found.push(row.text);
    });
  }
  return found;
}

/**
 * Judges the rows of a finished scan against another condition without reading the list again. Null when the page is
 * no longer the one that was read: another address or height, or an item in view that the scan did not see.
 */
export async function collectAgain(
  browser: RowReader,
  collector: Collector,
  plan: Plan,
  criterion: string,
  recorder: Recorder,
  read: { url: string; height: number; rows: string[] },
): Promise<{ collected: Collected; page: Page } | null> {
  const page = await browser.observe();
  if (page.url !== read.url || page.scroll.height !== read.height) return null;
  const known = new Set(read.rows);
  if (!(await browser.rows()).every((text) => known.has(text))) return null;
  const found = await matching(collector, page, plan, criterion, read.rows, recorder);
  const counts = { criterion, matched: found.length, seen: read.rows.length, rounds: 0, stopped: "bottom" as const };
  recorder.event("collect_end", { attempt: plan.attempt ?? 1, reused: true, ...counts });
  return { collected: { ...counts, items: found.slice(0, MAX_COLLECTED), seenRows: read.rows }, page };
}

export async function collectScan(
  browser: RowReader,
  collector: Collector,
  plan: Plan,
  criterion: string,
  recorder: Recorder,
  options: {
    attempt?: number;
    maxScrolls?: number;
    maxPages?: number;
    loadMore?: LoadMore | null;
    resume?: CollectResume | null;
  } = {},
): Promise<{ collected: Collected; page: Page }> {
  const attempt = options.attempt ?? plan.attempt ?? 1;
  const seen = new Set<string>(options.resume?.seen ?? []);
  const items: string[] = [...(options.resume?.items ?? [])];
  let matched = options.resume?.matched ?? 0;
  const knownListSigs = new Set<string>();
  let sigHeight = -1;
  const scan = await scanList(
    browser,
    options.maxScrolls ?? MAX_SCROLLS,
    async (page, round, pageNo) => {
      if (options.loadMore && pageNo === 0 && browser.mainListSigs && page.scroll.height !== sigHeight) {
        sigHeight = page.scroll.height;
        const sigs = await browser.mainListSigs();
        if (sigs.length) {
          knownListSigs.clear();
          for (const sig of sigs) knownListSigs.add(sig);
        }
      }
      const useSigs = pageNo > 0 && knownListSigs.size > 0;
      const sigs = useSigs ? [...knownListSigs] : [];
      const { rows: texts, reach } = browser.rowsAhead
        ? await browser.rowsAhead(sigs)
        : { rows: await (sigs.length ? browser.rows(sigs) : browser.rows()), reach: undefined };
      const fresh = texts.filter((text) => !seen.has(text) && seen.add(text));
      const hits = await matching(collector, page, plan, criterion, fresh, recorder);
      items.push(...hits.slice(0, Math.max(0, MAX_COLLECTED - items.length)));
      const found = hits.length;
      matched += found;
      recorder.event("collect_round", {
        attempt,
        round,
        y: page.scroll.y,
        height: page.scroll.height,
        rows: texts.length,
        new: fresh.length,
        matched: found,
      });
      return reach;
    },
    options.loadMore ?? null,
    options.maxPages ?? MAX_PAGES,
    options.resume ? { url: options.resume.url, y: options.resume.y } : null,
  );
  let page = scan.page;
  // A finished scan that pressed the control for more items ends on a later page; the next scan starts where this one did.
  // An unfinished one stays: it resumes from where it stopped.
  if (scan.stopped === "bottom" && page.url !== scan.startUrl && browser.goto) {
    await browser.goto(scan.startUrl);
    page = await browser.observe();
  }
  // Back to where the page was; on a later page, to its top, where a page's own form usually is.
  const y = page.url === scan.startUrl ? scan.startY : 0;
  if (page.scroll.y !== y) {
    await browser.act(scroll(y - page.scroll.y), page);
    page = await browser.observe();
  }
  const collected: Collected = {
    criterion,
    items,
    matched,
    seen: seen.size,
    rounds: scan.rounds,
    stopped: scan.stopped,
    ...(options.loadMore ? { pages: scan.pages } : {}),
    seenRows: [...seen],
    ...(scan.stopped !== "bottom"
      ? {
          resume: {
            url: scan.endUrl,
            y: scan.endY,
            seen: [...seen],
            items: [...items],
            matched,
          } satisfies CollectResume,
        }
      : {}),
  };
  const { items: _items, seenRows: _seenRows, resume: _resume, ...counts } = collected;
  recorder.event("collect_end", { attempt, ...counts });
  return { collected, page };
}
