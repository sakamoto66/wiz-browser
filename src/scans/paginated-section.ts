/**
 * Deterministic Paginated Section Scanner for product reviews and order history tables (0 Jev calls).
 * Every pagination click goes through observe() -> readOnly refuse check -> fresh() -> browser.act().
 */

import type { Actor } from "../agent/outcomes.ts";
import { sleep } from "../core/format.ts";
import { type Action, type Page, StalePage } from "../core/types.ts";

export type SectionKind = "reviews" | "orders";

export interface PaginatedSectionResult {
  scanned: boolean;
  kind: SectionKind;
  rows: number;
  pages: number;
  readOnlyDetail?: string;
}

// Each row's key tells rows apart, so a page that adds none ends the paging.
const EXTRACT_REVIEWS_JS = `(() => {
  return [...document.querySelectorAll('.review-item, li.item.review-item')].map((ri) => {
    const text = (selector) => (ri.querySelector(selector)?.innerText || '').trim();
    const author = text('.review-author .review-details-value, .review-author').replace(/^Review by\\s*/i, '').trim();
    return { key: text('.review-title') + '|' + author + '|' + text('.review-date time, .review-date') };
  });
})()`;

const EXTRACT_ORDERS_JS = `(() => {
  return [...document.querySelectorAll('.table-wrapper.orders-history tbody tr')].map((tr) => ({
    key: (tr.innerText || '').replace(/\\s+/g, ' ').trim(),
  }));
})()`;

function findNextSelectorJs(kind: SectionKind): string {
  const selector =
    kind === "reviews"
      ? "#customer-reviews a.action.next, .review-toolbar a.action.next, #product-review-container a.next"
      : ".order-products-toolbar a.action.next, .pages a.action.next";
  return `(() => {
    // A theme may render a hidden pager before the shown one.
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => {
      const r = e.getBoundingClientRect();
      return r.width > 0 || r.height > 0;
    });
    if (!el || el.matches(':disabled,[aria-disabled="true"],.disabled')) return null;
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
): Promise<PaginatedSectionResult> {
  if (!browser.evaluate) {
    return { scanned: false, kind, rows: 0, pages: 0 };
  }

  const countSelector =
    kind === "reviews" ? ".review-item, li.item.review-item" : ".table-wrapper.orders-history tbody tr";
  const initialCount = Number(
    await browser.evaluate(`document.querySelectorAll(${JSON.stringify(countSelector)}).length`).catch(() => 0),
  );
  if (initialCount === 0) {
    return { scanned: false, kind, rows: 0, pages: 0 };
  }

  const startPage = await browser.observe();
  const startUrl = String(startPage.url ?? "");
  const maxPages = kind === "reviews" ? 6 : 5;
  const extractJs = kind === "reviews" ? EXTRACT_REVIEWS_JS : EXTRACT_ORDERS_JS;
  const seen = new Set<string>();
  let pages = 0;

  for (let p = 0; p < maxPages; p++) {
    pages += 1;
    const extracted = (await browser.evaluate(extractJs)) as { key: string }[] | null;
    const before = seen.size;
    for (const r of extracted ?? []) {
      if (r.key) seen.add(r.key);
    }
    if (p > 0 && seen.size === before) break;

    const nextHint = (await browser.evaluate(findNextSelectorJs(kind))) as { label: string; title: string } | null;
    if (!nextHint) break;

    const page = await browser.observe();
    const nextAction = matchNextAction((page.actions ?? []) as Action[], nextHint);
    if (!nextAction) break;

    const clicked = await actClickSafe(browser, page, nextAction, refuse);
    if (!clicked.ok) {
      if (clicked.readOnlyDetail) {
        return { scanned: false, kind, rows: seen.size, pages, readOnlyDetail: clicked.readOnlyDetail };
      }
      break;
    }
    await sleep(kind === "reviews" ? 700 : 600);
  }

  if (pages > 1) {
    await returnToPageOne(browser, startUrl, kind, refuse);
  }

  return { scanned: true, kind, rows: seen.size, pages };
}
