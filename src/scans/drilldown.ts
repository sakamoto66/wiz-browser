/**
 * Read-only list-to-detail drilldown: collect list rows + detail links, filter matching rows in parallel via Jev,
 * pick each row's detail link, visit it via GET navigation, extract structured fields, and return to the list URL.
 * Jev only judges which observed link opens the row's item, which observed field name is each word of --fields, and
 * which blocks of a page are about a field it lacks; the decision and every copied value are code's.
 */

import type { Driver } from "../browser/driver.ts";
import type { Recorder } from "../core/metrics.ts";
import type { CoverageReason, Page, Plan } from "../core/types.ts";
import { bottomStaysPut } from "./auto-scan-pages.ts";
import { boxUnread, buildCoverage, endEvidence, saveCoverage, truncatedFor } from "./coverage.ts";
import { fallbackDateMatchedRows } from "./drilldown/date-match.ts";
import { fieldPicker } from "./drilldown/field-picker.ts";
import { linkPicker } from "./drilldown/link-picker.ts";
import { listLinksExpression } from "./drilldown/list-links.ts";
import { followNext, isAllowedDetailUrl, nextControl } from "./drilldown/next-control.ts";
import {
  type DrilldownResult,
  type FieldJudge,
  type LinkChooser,
  type ListRow,
  NOUL_YES,
  type RowFilter,
} from "./drilldown/types.ts";
import { isFatalVisitError, type TableOptions, type Visit, visitDetails } from "./drilldown/visit.ts";
import { type LoadMore, MAX_PAGES } from "./list-scanner.ts";
import { readPagerFacts } from "./pager-facts.ts";

export type {
  DrilldownResult,
  FieldJudge,
  FieldMatch,
  LabelView,
  LinkChooser,
  LinkView,
  RowFilter,
} from "./drilldown/types.ts";

const MORE_NAME_RE = /^(load more|show more|もっと見る)/i;
const BATCH = 40;
const MAX_COLLECT_ROWS = 500;
export const DEFAULT_MAX_ITEMS = 20;
export const HARD_MAX_ITEMS = 100;

export interface DrilldownOptions {
  match?: string | null;
  linkText?: string | null;
  linkChooser?: LinkChooser | null;
  fields?: string[] | null;
  fieldJudge?: FieldJudge | null;
  /** Also read the tables of each detail page. */
  tables?: TableOptions | null;
  maxItems?: number;
  /** Minimum noul score for `match` filtering (defaults to NOUL_YES = 0.7). Lower values preserve recall. */
  minMatchScore?: number;
  allowedDomains?: string[] | null;
  loadMore?: LoadMore | null;
  attempt?: number;
}

/**
 * The rows of the page not seen before, with only the links that may be visited. Rows in the same
 * sequence that carry no link at all are counted apart: they were read, but nothing opens them.
 */
function freshRows(
  raw: unknown,
  seen: Set<string>,
  listUrl: string,
  options: DrilldownOptions,
): { fresh: ListRow[]; linkless: number } {
  const linkText = options.linkText?.trim() || null;
  const fresh: ListRow[] = [];
  let linkless = 0;
  /** Rows whose only links may not be visited: they were read, but nothing opens them. */
  const outside: ListRow[] = [];
  for (const found of (Array.isArray(raw) ? raw : []) as ListRow[]) {
    if (!found?.links?.length && !found.bare && !found.side) {
      linkless += 1;
      continue;
    }
    const links = (found?.links ?? []).filter((l) => isAllowedDetailUrl(l.href, listUrl, options.allowedDomains));
    if (!links.length) {
      if (found.links?.length && !found.side && !found.bare) outside.push(found);
      continue;
    }
    // With --link-text the first link is the one to visit, so it alone tells rows apart.
    const key = JSON.stringify(linkText || found.bare ? links[0].href : links.map((l) => l.href));
    if (seen.has(key)) continue;
    seen.add(key);
    fresh.push({ ...found, links });
  }
  // Only rows of the list itself count (an advertisement elsewhere does not), or all when nothing can be opened.
  const lists = new Set(fresh.map((row) => row.list));
  for (const row of outside) {
    const key = JSON.stringify(row.links.map((l) => l.href));
    if (seen.has(key) || (lists.size && !lists.has(row.list))) continue;
    seen.add(key);
    linkless += 1;
  }
  return { fresh, linkless };
}

/** Without --link-text, rows in side columns are left out, unless the page has no other rows. */
function mainRows(rows: ListRow[], linkText: string | null): ListRow[] {
  const main = linkText ? rows : rows.filter((row) => !row.side);
  return main.length ? main : rows;
}

/** The rows Jev says meet the condition. */
async function matchingRows(
  rowFilter: RowFilter,
  page: Page,
  plan: Plan,
  match: string,
  rows: ListRow[],
  recorder: Recorder,
  minScore = NOUL_YES,
): Promise<ListRow[]> {
  if (!rowFilter.scoreNoul) {
    throw new Error("A Jev chooser with scoreNoul is required to filter drilldown rows with --match");
  }
  const scored: { row: ListRow; score: number }[] = [];
  for (let start = 0; start < rows.length; start += BATCH) {
    const chunk = rows.slice(start, start + BATCH);
    const items = chunk.map((c, i) => ({
      key: String(start + i + 1),
      instructions: {
        question:
          "Does this list row match the criterion? Treat equivalent date formats as matching (e.g. April 19, 2023 = 4/19/23 = 04/19/2023 = 2023-04-19).",
        criterion: match,
        row: c.row,
      },
    }));
    const state = {
      goal: plan.goal,
      url: page.url,
      title: page.title,
      criterion: match,
    };
    const scores = await rowFilter.scoreNoul(state, items, "drilldown_match");
    recorder.flushCalls(rowFilter);
    for (let i = 0; i < chunk.length; i++) {
      const score = scores.get(String(start + i + 1)) ?? 0;
      if (score >= minScore) scored.push({ row: chunk[i], score });
    }
  }
  if (minScore < NOUL_YES) scored.sort((a, b) => b.score - a.score);
  if (scored.length > 0) return scored.map((s) => s.row);
  return fallbackDateMatchedRows(match, rows);
}

/** Collects candidate links across the current list (and optional --more pages), filters via Jev, and visits detail pages read-only. */
export async function drilldownScan(
  browser: Driver,
  rowFilter: RowFilter | null,
  plan: Plan,
  options: DrilldownOptions,
  recorder: Recorder,
): Promise<DrilldownResult> {
  const attempt = options.attempt ?? plan.attempt ?? 1;
  const maxItems = Math.max(1, Math.min(HARD_MAX_ITEMS, options.maxItems ?? DEFAULT_MAX_ITEMS));
  const match = options.match?.trim() || null;
  const linkText = options.linkText?.trim() || null;
  const fields = options.fields?.length ? [...new Set(options.fields)] : null;
  if (fields && !options.fieldJudge) throw new Error("A Jev chooser is required to match drilldown --fields");
  const pickFields = fields ? fieldPicker(options.fieldJudge as FieldJudge, fields, plan, recorder, attempt) : null;

  let page: Page = await browser.observe();
  const listPage = page;
  const listUrl = String(page.url ?? "");
  const seenRows = new Set<string>();
  /** Matched rows whose link is not picked yet. */
  const pending: ListRow[] = [];
  const collected: ListRow[] = [];
  const links = linkPicker(options.linkChooser ?? null, linkText, listUrl, recorder, attempt);
  const toVisit: Visit[] = [];
  const chosen = new Set<string>();
  let totalSeen = 0;
  let matched = 0;
  let skipped = 0;
  let pages = 0;
  let skippedSide = 0;
  let linklessRows = 0;
  const reasons = new Set<CoverageReason>();
  let hitRowLimit = false;
  let hitPageLimit = false;
  let stoppedByMaxItems = false;
  let endedNaturally = false;
  const opened = new Set([listUrl]);

  const pickPending = async () => {
    while (pending.length && toVisit.length < maxItems) {
      const row = pending.shift() as ListRow;
      const link = await links.pick(row);
      if (!link) skipped += 1;
      else if (!chosen.has(link.href)) {
        chosen.add(link.href);
        toVisit.push({ row: row.row, ...link });
      }
    }
  };

  while (true) {
    const raw = await browser.evaluate(listLinksExpression(linkText));
    if (!Array.isArray(raw)) {
      reasons.add("read_failed");
      break;
    }
    const found = freshRows(raw, seenRows, listUrl, options);
    linklessRows += found.linkless;
    const fresh = mainRows(found.fresh, linkText);
    skippedSide += found.fresh.length - fresh.length;
    totalSeen += fresh.length;
    for (const row of fresh) links.see(row);

    if (match) {
      collected.push(...fresh);
      if (totalSeen >= MAX_COLLECT_ROWS) {
        hitRowLimit = true;
        break;
      }
      if (pages >= MAX_PAGES) {
        hitPageLimit = true;
        break;
      }
    } else {
      matched += fresh.length;
      pending.push(...fresh);
      await pickPending();
      if (toVisit.length >= maxItems) {
        stoppedByMaxItems = true;
        break;
      }
      if (pages >= MAX_PAGES) {
        hitPageLimit = true;
        break;
      }
    }
    let loaded: Page | null;
    try {
      loaded = options.loadMore
        ? await options.loadMore(page)
        : await followNext(browser, listUrl, opened, options.allowedDomains);
    } catch (error) {
      if (isFatalVisitError(error)) throw error;
      reasons.add("read_failed");
      break;
    }
    if (!loaded) {
      endedNaturally = true;
      break;
    }
    pages += 1;
    page = loaded;
  }

  if (match) {
    if (!rowFilter?.scoreNoul) {
      throw new Error("A Jev chooser is required to filter drilldown rows with --match");
    }
    const kept = await matchingRows(
      rowFilter,
      listPage,
      plan,
      match,
      collected,
      recorder,
      options.minMatchScore ?? NOUL_YES,
    );
    matched = kept.length;
    pending.push(...kept);
    await pickPending();
  }

  // Left over when the limit stopped the reading, or when more of the list needs a press.
  const next = await nextControl(browser);
  const facts = await readPagerFacts(browser, () => reasons.add("read_failed"));
  const evidenceKind = facts ? endEvidence(facts, { arrivedViaNext: pages > 0, rowsCount: totalSeen }) : null;
  // A next control that is not marked off overrides the evidence, and
  // "no pager parts" also needs the bottom of the page to stay put.
  // A load-more found anywhere on the page, or a next beside a numbered last page, is something else's.
  const liveNext =
    next !== null && !facts?.nextDisabled && evidenceKind !== "numbered_last" && !MORE_NAME_RE.test(next.name);
  const grows = evidenceKind === "no_parts" && !liveNext && endedNaturally && !(await bottomStaysPut(browser));
  const byFacts = evidenceKind !== null && !liveNext && !grows;
  const hasEvidence = facts ? byFacts : endedNaturally && !next;
  if (!toVisit.length && pages && listUrl) await browser.goto?.(listUrl);

  const { items, failed } = await visitDetails(browser, toVisit, listUrl, listPage, pickFields, options.tables ?? null);
  if (failed.length) reasons.add("detail_failed");
  const unreadableRows = linklessRows + skipped;
  if (unreadableRows > 0) reasons.add("row_unreadable");
  if (!hasEvidence) {
    if (grows || (facts && boxUnread(facts))) reasons.add("scroll_limit");
    else if (hitPageLimit) reasons.add("page_limit");
    else if (hitRowLimit) reasons.add("row_limit");
    else if (pending.length > 0 || stoppedByMaxItems) reasons.add("row_limit");
    else if (facts?.statedTotal != null && facts.statedTotal !== totalSeen) reasons.add("total_mismatch");
    else reasons.add("pager_unrecognized");
  } else if (pending.length > 0) {
    reasons.add("row_limit");
  }
  if (facts?.statedTotal != null && !skippedSide && facts.statedTotal !== totalSeen) reasons.add("total_mismatch");
  const coverage = buildCoverage({
    reasons: [...reasons],
    pages: pages + 1,
    rows: totalSeen,
    ...(facts?.statedTotal != null ? { stated_total: facts.statedTotal } : {}),
    ...(unreadableRows > 0 ? { unreadable_rows: unreadableRows } : {}),
    ...(failed.length ? { failed_details: failed } : {}),
  });
  coverage.complete = hasEvidence && reasons.size === 0;
  saveCoverage(plan, listUrl, plan.goal, coverage, match !== null);

  const result: DrilldownResult = {
    list_url: listUrl,
    match,
    seen: totalSeen,
    matched,
    visited: items.length,
    truncated: truncatedFor(coverage.reasons, pending.length > 0),
    coverage,
    ...(failed.length ? { failed_details: failed } : {}),
    ...(skipped ? { skipped_no_link: skipped } : {}),
    ...(skippedSide ? { skipped_side: skippedSide } : {}),
    ...(next ? { next_control: next.name, ...(next.href ? { next_is_link: true as const } : {}) } : {}),
    ...(options.loadMore || pages ? { pages } : {}),
    items,
  };
  recorder.event("drilldown_end", {
    attempt,
    seen: result.seen,
    matched: result.matched,
    visited: result.visited,
    truncated: result.truncated,
    ...(skipped ? { skipped_no_link: skipped } : {}),
    ...(skippedSide ? { skipped_side: skippedSide } : {}),
    ...(coverage.reasons.length ? { coverage_reasons: coverage.reasons.join(",") } : {}),
    ...(failed.length ? { failed_details: failed.length } : {}),
    ...(result.next_control !== undefined ? { next_control: result.next_control } : {}),
    ...(links.overLimit() ? { link_limit_rows: links.overLimit() } : {}),
    ...(result.pages !== undefined ? { pages: result.pages } : {}),
  });
  return result;
}
