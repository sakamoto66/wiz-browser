/**
 * Read-only list-to-detail drilldown: collect list rows + detail links, filter matching rows in parallel via Jev,
 * pick each row's detail link, visit it via GET navigation, extract structured fields, and return to the list URL.
 * Jev only judges which observed link opens the row's item, which observed field name is each word of --fields, and
 * which blocks of a page are about a field it lacks; the decision and every copied value are code's.
 */

import type { Driver } from "../browser/driver.ts";
import { hostAllowed } from "../core/hosts.ts";
import type { Recorder } from "../core/metrics.ts";
import type { Page, Plan } from "../core/types.ts";
import * as extract from "../extract/index.ts";
import { fallbackDateMatchedRows } from "./drilldown/date-match.ts";
import { detailExtractExpression } from "./drilldown/detail-extract.ts";
import { fieldPicker } from "./drilldown/field-picker.ts";
import { linkPicker } from "./drilldown/link-picker.ts";
import { listLinksExpression } from "./drilldown/list-links.ts";
import { type NextControl, nextControlExpression } from "./drilldown/next-control.ts";
import {
  type Detail,
  type DetailTables,
  type DrilldownItem,
  type DrilldownResult,
  type FieldJudge,
  type LinkChooser,
  type ListRow,
  NOUL_YES,
  type RowFilter,
} from "./drilldown/types.ts";
import { type LoadMore, MAX_PAGES } from "./list-scanner.ts";

export type {
  DrilldownResult,
  FieldJudge,
  FieldMatch,
  LabelView,
  LinkChooser,
  LinkView,
  RowFilter,
} from "./drilldown/types.ts";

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

type TableOptions = Pick<extract.Options, "within" | "columns" | "index" | "rows">;

/** The tables of the page the browser is on. */
async function detailTables(browser: Driver, options: TableOptions): Promise<DetailTables> {
  const raw = (await browser.evaluate(extract.expression("table", options.within))) as extract.Raw;
  const built = extract.build("table", raw, { ...options, expectCount: null });
  return {
    result: built.result,
    ...(built.reason === "stale" ? { stale: true as const } : {}),
    records: built.records.map((record) => record.values),
    ...(built.missingColumns.length ? { missing_columns: built.missingColumns } : {}),
    ...(built.notes.length ? { notes: built.notes } : {}),
  };
}

/** Validates that a detail href stays within the same origin (or configured allowed_domains) and safe schemes. */
function isAllowedDetailUrl(href: string, listUrl: string, allowedDomains?: string[] | null): boolean {
  let target: URL;
  let base: URL;
  try {
    base = new URL(listUrl);
    target = new URL(href, base);
  } catch {
    return false;
  }
  if (!["http:", "https:", "file:"].includes(target.protocol)) return false;
  if (target.protocol !== base.protocol) return false;
  if (allowedDomains?.length) return hostAllowed(target.href, allowedDomains);
  if (target.protocol === "file:") return true;
  return target.origin === base.origin;
}

/** A matched row's link to visit. */
interface Visit {
  row: string;
  href: string;
  uncertain: boolean;
}

/** The rows of the page not seen before, with only the links that may be visited. */
function freshRows(raw: unknown, seen: Set<string>, listUrl: string, options: DrilldownOptions): ListRow[] {
  const linkText = options.linkText?.trim() || null;
  const fresh: ListRow[] = [];
  for (const found of (Array.isArray(raw) ? raw : []) as ListRow[]) {
    const links = (found?.links ?? []).filter((l) => isAllowedDetailUrl(l.href, listUrl, options.allowedDomains));
    if (!links.length) continue;
    // With --link-text the first link is the one to visit, so it alone tells rows apart.
    const key = JSON.stringify(linkText || found.bare ? links[0].href : links.map((l) => l.href));
    if (seen.has(key)) continue;
    seen.add(key);
    fresh.push({ ...found, links });
  }
  return fresh;
}

const nextControl = async (browser: Driver): Promise<NextControl | null> => {
  const found = (await browser.evaluate(nextControlExpression())) as NextControl | null;
  return typeof found?.name === "string" ? found : null;
};

/** Opens the page a next-page link leads to, by GET: nothing is pressed. Null when there is no such link to follow. */
async function followNext(
  browser: Driver,
  listUrl: string,
  opened: Set<string>,
  allowedDomains?: string[] | null,
): Promise<Page | null> {
  const href = typeof browser.goto === "function" ? (await nextControl(browser))?.href : null;
  if (!href || opened.has(href) || !isAllowedDetailUrl(href, listUrl, allowedDomains)) return null;
  opened.add(href);
  await browser.goto?.(href);
  return await browser.observe();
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

/** Visits each chosen link, reads its fields, and returns to the list page, also after a failure. */
async function visitDetails(
  browser: Driver,
  toVisit: Visit[],
  listUrl: string,
  listPage: Page,
  pickFields: ReturnType<typeof fieldPicker> | null,
  tables: TableOptions | null,
): Promise<DrilldownItem[]> {
  const items: DrilldownItem[] = [];
  if (toVisit.length > 0 && !browser.goto) {
    throw new Error("This browser engine does not support URL navigation for drilldown");
  }
  const navigate = browser.goto?.bind(browser);
  try {
    for (const candidate of toVisit) {
      await navigate?.(candidate.href);
      const extracted = (await browser.evaluate(detailExtractExpression(Boolean(pickFields)))) as Detail;
      const detail: Detail = { ...extracted, fields: extracted?.fields ?? {} };
      const read = tables ? await detailTables(browser, tables) : null;
      items.push({
        row: candidate.row,
        url: detail.url ?? candidate.href,
        title: detail.title ?? "",
        ...(pickFields
          ? await pickFields(detail, listPage)
          : { fields: detail.fields, ...(detail.snippet && !read?.records.length ? { snippet: detail.snippet } : {}) }),
        ...(read ? { tables: read } : {}),
        ...(candidate.uncertain ? { link_uncertain: true as const } : {}),
      });
    }
  } finally {
    if (toVisit.length > 0 && listUrl) {
      await navigate?.(listUrl).catch(() => {});
    }
  }
  return items;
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
    const found = freshRows(raw, seenRows, listUrl, options);
    const fresh = mainRows(found, linkText);
    skippedSide += found.length - fresh.length;
    totalSeen += fresh.length;
    for (const row of fresh) links.see(row);

    if (match) {
      collected.push(...fresh);
      if (totalSeen >= MAX_COLLECT_ROWS || pages >= MAX_PAGES) break;
    } else {
      matched += fresh.length;
      pending.push(...fresh);
      await pickPending();
      if (toVisit.length >= maxItems || pages >= MAX_PAGES) break;
    }
    const loaded = options.loadMore
      ? await options.loadMore(page)
      : await followNext(browser, listUrl, opened, options.allowedDomains);
    if (!loaded) break;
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
  if (!toVisit.length && pages && listUrl) await browser.goto?.(listUrl);

  const items = await visitDetails(browser, toVisit, listUrl, listPage, pickFields, options.tables ?? null);

  const result: DrilldownResult = {
    list_url: listUrl,
    match,
    seen: totalSeen,
    matched,
    visited: items.length,
    truncated: pending.length > 0,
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
    ...(result.next_control !== undefined ? { next_control: result.next_control } : {}),
    ...(links.overLimit() ? { link_limit_rows: links.overLimit() } : {}),
    ...(result.pages !== undefined ? { pages: result.pages } : {}),
  });
  return result;
}
