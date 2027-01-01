/**
 * Deterministic Paginated Section Scanner for product reviews and order history tables (0 Jev calls).
 * Every pagination click goes through observe() -> readOnly refuse check -> fresh() -> browser.act().
 */

import type { Actor } from "../agent/outcomes.ts";
import { sleep } from "../core/format.ts";
import { type Action, type Coverage, type CoverageReason, type Page, type Plan, StalePage } from "../core/types.ts";
import { bottomStaysPut } from "./auto-scan-pages.ts";
import { boxUnread, buildCoverage, endEvidence, saveCoverage } from "./coverage.ts";
import { readPagerFacts } from "./pager-facts.ts";

export type SectionKind = "reviews" | "orders";

export interface PaginatedSectionResult {
  scanned: boolean;
  kind: SectionKind;
  rows: number;
  pages: number;
  complete?: boolean;
  coverage?: Coverage;
  text?: string;
  readOnlyDetail?: string;
}

// Each row's key tells rows apart, so a page that adds none ends the paging.
const EXTRACT_REVIEWS_JS = `(() => {
  return [...document.querySelectorAll('.review-item, li.item.review-item')].map((ri) => {
    const text = (selector) => (ri.querySelector(selector)?.innerText || '').trim();
    const title = text('.review-title');
    const author = text('.review-author .review-details-value, .review-author').replace(/^Review by\\s*/i, '').trim();
    const date = text('.review-date time, .review-date');
    const body = text('.review-content');
    const ratings = [...ri.querySelectorAll('.rating-result')].map((el) => {
      const label = (el.closest('.rating-summary-item, .rating-item')?.querySelector('.rating-label')?.innerText || '').trim();
      const raw = el.getAttribute('title') || el.querySelector('span')?.style?.width || '';
      const m = /([0-9]+(?:\\.[0-9]+)?)\\s*%/.exec(raw);
      const stars = m ? ((Number(m[1]) / 20).toFixed(1) + '/5 stars (' + m[1] + '%)') : raw;
      return (label ? label + ': ' : '') + stars;
    }).filter(Boolean).join(', ');
    const line = [
      title ? 'Title: ' + title : '',
      author ? 'Author: ' + author : '',
      date ? 'Date: ' + date : '',
      ratings ? 'Rating: ' + ratings : '',
      body ? 'Content: ' + body : '',
    ].filter(Boolean).join(' | ');
    return { key: title + '|' + author + '|' + date + '|' + ratings + '|' + body, line };
  });
})()`;

const IS_LOADING_JS = `(() => {
  const sels = '[aria-busy="true"], .loading-mask, .loader, [data-role="loader"]';
  return [...document.querySelectorAll(sels)].some((el) => {
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
})()`;

async function waitForPageChange(
  browser: Actor,
  extractJs: string,
  prevSig: string,
  prevUrl: string,
  maxWaitMs: number,
): Promise<void> {
  if (!browser.evaluate || maxWaitMs <= 0) return;
  const deadline = Date.now() + maxWaitMs;
  await sleep(Math.min(100, maxWaitMs));
  while (Date.now() < deadline) {
    try {
      const loading = Boolean(await browser.evaluate(IS_LOADING_JS).catch(() => false));
      const rows = (await browser.evaluate(extractJs)) as { key: string }[] | null;
      const sig = (rows ?? []).map((r) => r.key).join("\n");
      const curUrl = String((await browser.evaluate("location.href").catch(() => "")) ?? "");
      if (!loading && rows && rows.length > 0 && (sig !== prevSig || (curUrl && curUrl !== prevUrl))) {
        return;
      }
    } catch (error) {
      if (!(error instanceof StalePage)) throw error;
    }
    await sleep(150);
  }
}

const EXTRACT_ORDERS_JS = `(() => {
  return [...document.querySelectorAll('.table-wrapper.orders-history tbody tr')].map((tr) => {
    const line = (tr.innerText || '').replace(/\\s+/g, ' ').trim();
    return { key: line, line };
  });
})()`;

function rowSelector(kind: SectionKind): string {
  return kind === "reviews" ? ".review-item, li.item.review-item" : ".table-wrapper.orders-history tbody tr";
}

function anyRowShownJs(kind: SectionKind): string {
  return `[...document.querySelectorAll(${JSON.stringify(rowSelector(kind))})].some((e) => e.getClientRects().length > 0)`;
}

function findNextSelectorJs(kind: SectionKind): string {
  const selector =
    kind === "reviews"
      ? "#customer-reviews a.action.next, .review-toolbar a.action.next, #product-review-container a.next"
      : ".order-products-toolbar a.action.next, .pages a.action.next";
  return `(() => {
    // A theme may render a hidden pager before the shown one.
    const shown = (e) => {
      const r = e.getBoundingClientRect();
      return r.width > 0 || r.height > 0;
    };
    const all = [...document.querySelectorAll(${JSON.stringify(selector)})];
    const off = (e) => e.matches(':disabled,[aria-disabled="true"],.disabled');
    const el = all.find(shown);
    if (!el) return all.some((e) => !off(e)) ? { label: '', title: '', hidden: true } : null;
    if (off(el)) return null;
    const label = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || '').replace(/\\s+/g, ' ').trim();
    return { label, title: el.getAttribute('title') || '' };
  })()`;
}

function matchNextAction(actions: Action[], hint: { label: string; title: string }): Action | undefined {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  const wanted = [norm(hint.label), norm(hint.title)].filter(Boolean);
  const clicks = actions.filter((a) => a.kind === "click");
  return (
    clicks.find((a) => wanted.includes(norm(String(a.label ?? "")))) ??
    clicks.find((a) => /^next(\s+page)?$/i.test(norm(String(a.label ?? ""))))
  );
}

type ClickOutcome = { ok: true } | { ok: false; readOnlyDetail?: string };

async function actClickSafe(
  browser: Actor,
  observed: Page,
  target: Action,
  refuse: ((action: Action) => string | null) | null | undefined,
): Promise<ClickOutcome> {
  const refusedInitial = refuse?.(target) ?? null;
  if (refusedInitial) return { ok: false, readOnlyDetail: `read-only: ${refusedInitial}` };

  let page = observed;
  let action = target;
  if (target.offscreen && Number.isInteger(target.node)) {
    const revealAction: Action = { kind: "reveal", node: target.node, label: target.label };
    const refusedReveal = refuse?.(revealAction) ?? null;
    if (refusedReveal) return { ok: false, readOnlyDetail: `read-only: ${refusedReveal}` };
    if (!(await browser.fresh(page, revealAction))) return { ok: false };
    try {
      await browser.act(revealAction, page);
    } catch (error) {
      if (error instanceof StalePage) return { ok: false };
      throw error;
    }
    page = await browser.observe();
    const refound = ((page.actions ?? []) as Action[]).find(
      (a) => a.node === target.node && a.kind === target.kind && (a.value ?? null) === (target.value ?? null),
    );
    if (!refound) return { ok: false };
    const refusedRefound = refuse?.(refound) ?? null;
    if (refusedRefound) return { ok: false, readOnlyDetail: `read-only: ${refusedRefound}` };
    action = refound;
  }

  if (!(await browser.fresh(page, action))) return { ok: false };
  try {
    await browser.act(action, page, null);
    return { ok: true };
  } catch (error) {
    if (error instanceof StalePage) return { ok: false };
    throw error;
  }
}

async function returnToPageOne(
  browser: Actor,
  startUrl: string,
  kind: SectionKind,
  refuse: ((action: Action) => string | null) | null | undefined,
): Promise<void> {
  const page = await browser.observe();
  if (kind === "orders" || (startUrl && page.url !== startUrl)) {
    if (startUrl && browser.goto) {
      await browser.goto(startUrl);
      await sleep(300);
      return;
    }
  }
  const page1Action = ((page.actions ?? []) as Action[]).find(
    (a) =>
      a.kind === "click" &&
      /^(page\s*1|1)$/i.test(String(a.label ?? "").trim()) &&
      /page|review|order/i.test(`${String(a.label ?? "")} ${String(a.context ?? "")}`),
  );
  if (page1Action) {
    const res = await actClickSafe(browser, page, page1Action, refuse);
    if (res.ok) await sleep(300);
    return;
  }
  if (startUrl && browser.goto) {
    await browser.goto(startUrl);
    await sleep(300);
  }
}

/** Deterministically scans paginated reviews or order history tables with 0 Jev calls. */
export async function scanPaginatedSectionIfPresent(
  browser: Actor,
  kind: SectionKind,
  refuse: ((action: Action) => string | null) | null = null,
  maxWaitMs = 4000,
  opts: { plan?: Plan | null; goal?: string } = {},
): Promise<PaginatedSectionResult> {
  if (!browser.evaluate) {
    return { scanned: false, kind, rows: 0, pages: 0 };
  }

  const countSelector = rowSelector(kind);
  const initialCount = Number(
    await browser.evaluate(`document.querySelectorAll(${JSON.stringify(countSelector)}).length`).catch(() => 0),
  );
  if (initialCount === 0) {
    return { scanned: false, kind, rows: 0, pages: 0 };
  }

  const startPage = await browser.observe();
  const startUrl = String(startPage.url ?? "");
  const maxPages = 10;
  const extractJs = kind === "reviews" ? EXTRACT_REVIEWS_JS : EXTRACT_ORDERS_JS;
  const seen = new Set<string>();
  const lines: string[] = [];
  let pages = 0;
  const reasons = new Set<CoverageReason>();
  let evidence = false;
  let arrivedViaNext = false;
  let finished = false;
  let statedTotal: number | undefined;
  const unreadPager = () => reasons.add("read_failed");
  const startFacts = await readPagerFacts(browser, unreadPager);
  if (startFacts) {
    if (startFacts.statedTotal !== null) statedTotal = startFacts.statedTotal;
    const notFromStart =
      startFacts.currentPage !== null ? startFacts.currentPage !== 1 : startFacts.hasPrev && !startFacts.prevDisabled;
    if (notFromStart) reasons.add("not_from_start");
  }

  const checkEvidence = async (hasNextHint: boolean): Promise<void> => {
    const f = await readPagerFacts(browser, unreadPager);
    if (f) {
      if (f.statedTotal !== null) statedTotal = f.statedTotal;
      const kind = endEvidence(f, { arrivedViaNext, rowsCount: seen.size });
      if (boxUnread(f) || (kind === "no_parts" && !(await bottomStaysPut(browser, refuse))))
        reasons.add("scroll_limit");
      else if (kind) evidence = true;
      else if (f.statedTotal !== null && f.statedTotal !== seen.size) reasons.add("total_mismatch");
      else reasons.add("pager_unrecognized");
      return;
    }
    if (!hasNextHint) evidence = true;
    else reasons.add("pager_unrecognized");
  };

  for (let p = 0; p < maxPages; p++) {
    pages += 1;
    const extracted = (await browser.evaluate(extractJs)) as { key: string; line?: string }[] | null;
    if (extracted === null) {
      reasons.add("read_failed");
      finished = true;
      break;
    }
    const pageSig = (extracted ?? []).map((r) => r.key).join("\n");
    const before = seen.size;
    for (const r of extracted ?? []) {
      if (r.key && !seen.has(r.key)) {
        seen.add(r.key);
        lines.push(`[p${pages}] ${r.line ?? r.key}`);
      }
    }

    const nextHint = (await browser.evaluate(findNextSelectorJs(kind))) as {
      label: string;
      title: string;
      hidden?: boolean;
    } | null;
    // Rows and pager both hidden: the section is closed (an unopened tab), not on its last page.
    if (p === 0 && nextHint?.hidden && !(await browser.evaluate(anyRowShownJs(kind)))) {
      return { scanned: false, kind, rows: 0, pages: 0 };
    }
    if (p > 0 && seen.size === before) {
      finished = true;
      if (nextHint && !nextHint.hidden) reasons.add("next_unresponsive");
      else await checkEvidence(false);
      break;
    }
    if (!nextHint || nextHint.hidden) {
      finished = true;
      await checkEvidence(false);
      break;
    }

    const page = await browser.observe();
    const curUrl = String(page.url ?? "");
    const nextAction = matchNextAction((page.actions ?? []) as Action[], nextHint);
    if (!nextAction) {
      finished = true;
      reasons.add("pager_unrecognized");
      break;
    }

    const clicked = await actClickSafe(browser, page, nextAction, refuse);
    if (!clicked.ok) {
      if (clicked.readOnlyDetail) {
        const coverage = buildCoverage({ reasons: ["read_only"], pages, rows: seen.size });
        saveCoverage(opts.plan, startUrl, opts.goal ?? "", coverage, Boolean(opts.goal?.trim()));
        return {
          scanned: false,
          kind,
          rows: seen.size,
          pages,
          complete: false,
          coverage,
          readOnlyDetail: clicked.readOnlyDetail,
        };
      }
      finished = true;
      reasons.add("read_failed");
      break;
    }
    arrivedViaNext = true;
    await waitForPageChange(browser, extractJs, pageSig, curUrl, maxWaitMs);
  }
  if (!finished) reasons.add("page_limit");
  if (statedTotal !== undefined && statedTotal !== seen.size) reasons.add("total_mismatch");

  if (pages > 1) await returnToPageOne(browser, startUrl, kind, refuse);

  const coverage = buildCoverage({
    reasons: [...reasons],
    pages,
    rows: seen.size,
    ...(statedTotal !== undefined ? { stated_total: statedTotal } : {}),
  });
  coverage.complete = evidence && reasons.size === 0;
  saveCoverage(opts.plan, startUrl, opts.goal ?? "", coverage, Boolean(opts.goal?.trim()));
  return { scanned: true, kind, rows: seen.size, pages, complete: coverage.complete, coverage, text: lines.join("\n") };
}
