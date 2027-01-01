/**
 * How far a list was read (Coverage), why it stopped short, and the in-page facts that
 * decide whether "read to the end" is proven. Shared by auto-scan, drilldown and the
 * paginated-section scan; the row extraction and the pressing stay in each scanner.
 */

import type { Coverage, CoverageReason, Plan, SavedCoverage, ScannedListSummary } from "../core/types.ts";
import type { PagerFacts } from "./pager-facts.ts";

export type { Coverage, CoverageReason, SavedCoverage } from "../core/types.ts";

const LIMIT_REASONS: ReadonlySet<CoverageReason> = new Set(["row_limit", "page_limit", "scroll_limit", "time_limit"]);

const isLimitReason = (reason: CoverageReason): boolean => LIMIT_REASONS.has(reason);

const REASON_NOTES: Record<CoverageReason, string> = {
  row_limit: "stopped at the row limit (raise max_items to read further)",
  page_limit: "stopped at the page limit",
  scroll_limit: "stopped at the scroll limit",
  time_limit: "stopped at the time limit",
  read_only: "a read-only session refused to turn the list",
  next_unresponsive: "the next/more control did not change the list",
  pager_unrecognized: "the pager could not be recognised, so the list may continue",
  row_unreadable: "some rows could not be read",
  detail_failed: "some detail pages could not be opened",
  total_mismatch: "the rows read do not match the total the page states",
  read_failed: "reading the list failed partway",
  not_from_start: "the list was not read from its first page/top",
};

/** Host-facing notes for why a result is not whole, one per Coverage reason. */
export function coverageNotes(coverage: Coverage | undefined): string[] {
  if (!coverage) return [];
  return coverage.reasons.map((reason) => {
    if (reason === "detail_failed" && coverage.failed_details?.length) {
      return `${coverage.failed_details.length} detail page(s) could not be opened`;
    }
    if (reason === "row_unreadable" && coverage.unreadable_rows) {
      return `${coverage.unreadable_rows} row(s) could not be read`;
    }
    return REASON_NOTES[reason];
  });
}

/** `truncated` when a limit stopped the reading, or when the returned items were culled. */
export function truncatedFor(reasons: readonly CoverageReason[], culled: boolean): boolean {
  return culled || reasons.some(isLimitReason);
}

export interface CoverageParts {
  reasons?: CoverageReason[];
  pages: number;
  rows: number;
  stated_total?: number;
  unreadable_rows?: number;
  featured_rows?: number;
  failed_details?: { url: string; reason: string }[];
}

/** A Coverage whose `complete` is true exactly when no reason stops it. */
export function buildCoverage(parts: CoverageParts): Coverage {
  const reasons = [...new Set(parts.reasons ?? [])];
  return {
    complete: reasons.length === 0,
    reasons,
    pages: parts.pages,
    rows: parts.rows,
    ...(parts.stated_total !== undefined ? { stated_total: parts.stated_total } : {}),
    ...(parts.unreadable_rows ? { unreadable_rows: parts.unreadable_rows } : {}),
    ...(parts.featured_rows !== undefined ? { featured_rows: parts.featured_rows } : {}),
    ...(parts.failed_details?.length ? { failed_details: parts.failed_details } : {}),
  };
}

/** The saved Coverage for this URL and goal, if a scan already recorded one. */
export function savedCoverage(plan: Plan | null | undefined, url: string, goal: string): SavedCoverage | undefined {
  return (plan?.list_coverage ?? []).find((s) => s.url === url && s.goal === goal);
}

/** Records (or replaces) the Coverage for this URL and goal. A failed scan keeps its mark. */
export function saveCoverage(
  plan: Plan | null | undefined,
  url: string,
  goal: string,
  coverage: Coverage,
  requiresAll?: boolean,
): void {
  if (!plan || !url) return;
  const prev = savedCoverage(plan, url, goal);
  const entry: SavedCoverage = {
    url,
    goal,
    ...((requiresAll ?? prev?.requires_all) ? { requires_all: true } : {}),
    coverage,
    ...(prev?.unresponsive_controls?.length ? { unresponsive_controls: prev.unresponsive_controls } : {}),
  };
  plan.list_coverage = [...(plan.list_coverage ?? []).filter((s) => !(s.url === url && s.goal === goal)), entry];
}

/** Remembers a control (by the label it was pressed under) that never changed the list. */
export function markUnresponsive(plan: Plan | null | undefined, url: string, goal: string, control: string): void {
  if (!plan || !url || !control) return;
  const entry = savedCoverage(plan, url, goal);
  if (!entry) {
    // The scan is still running and saves its Coverage at the end; keep the mark from now so the
    // saved entry (which preserves it) and any later scan already know the control is dead.
    plan.list_coverage = [
      ...(plan.list_coverage ?? []),
      {
        url,
        goal,
        coverage: { complete: false, reasons: ["next_unresponsive"], pages: 0, rows: 0 },
        unresponsive_controls: [control],
      },
    ];
    return;
  }
  entry.unresponsive_controls = [...new Set([...(entry.unresponsive_controls ?? []), control])];
}

/** Whether this control was already found unresponsive for this URL and goal. */
export function wasUnresponsive(plan: Plan | null | undefined, url: string, goal: string, control: string): boolean {
  return savedCoverage(plan, url, goal)?.unresponsive_controls?.includes(control) ?? false;
}

export type EndEvidence_kind = "disabled" | "disappeared" | "numbered_last" | "returned" | "total" | "no_parts";

/** The list's inner scroll box still holds rows below what is shown. */
export const boxUnread = (facts: PagerFacts): boolean => facts.innerScroll.found && !facts.innerScroll.atBottom;

/**
 * The end-of-list evidence in the pager facts, if any. `returned` (next wrapped to an
 * already-read page) is decided by the scanner, which sees the page signatures.
 */
export function endEvidence(
  facts: PagerFacts,
  opts: { arrivedViaNext: boolean; rowsCount: number },
): EndEvidence_kind | null {
  if (boxUnread(facts)) return null; // Only the rows shown in the inner scroll box were read.
  if (facts.hasLoadMore && !facts.loadMoreDisabled) return null; // The list's own control can still add rows.
  if (facts.hasNextShape && facts.nextDisabled) return "disabled";
  if (
    !facts.hasNextShape &&
    facts.currentPage !== null &&
    facts.maxPage !== null &&
    facts.currentPage >= facts.maxPage &&
    !facts.hasUnknownAfterCurrent
  ) {
    return "numbered_last";
  }
  if (opts.arrivedViaNext && !facts.hasNextShape && facts.partsPresent && !facts.hasNumberSequence) {
    return "disappeared";
  }
  if (facts.statedTotal !== null && facts.statedTotal === opts.rowsCount) return "total";
  if (!facts.partsPresent) return "no_parts";
  return null;
}

const MAX_READ_ITEMS = 500;
const MAX_READ_CHARS = 40_000;

export interface FormatScannedListExtra {
  reasons?: import("../core/types.ts").CoverageReason[];
  failed_details?: { url: string; reason: string }[];
}

/** Formats scanned rows into a bounded list payload for `DoResult.list`. */
export function formatScannedList(
  rows: readonly { text: string; inFeatured: boolean; href?: string | null }[],
  complete: boolean,
  pages: number,
  extra: FormatScannedListExtra = {},
): ScannedListSummary {
  const nonFeatured = rows.filter((r) => !r.inFeatured);
  const pool = nonFeatured.length ? nonFeatured : rows;
  const featuredRows = rows.length - pool.length;
  const items: string[] = [];
  let chars = 0;
  let culled = false;
  for (const row of pool) {
    const base = row.text.trim();
    if (!base) continue;
    const line = row.href && !base.includes(row.href) ? `${base} [${row.href}]` : base;
    if (items.length >= MAX_READ_ITEMS || chars + line.length > MAX_READ_CHARS) {
      culled = true;
      break;
    }
    items.push(line);
    chars += line.length + 1;
  }
  const reasons = extra.reasons ?? [];
  const truncated = culled || reasons.some((r) => r.endsWith("_limit"));
  return {
    complete,
    pages,
    count: pool.length,
    items,
    reasons,
    featured_rows: featuredRows,
    failed_details: extra.failed_details ?? [],
    ...(truncated ? { truncated } : {}),
  };
}
