/**
 * Deterministic Paginated Section Scanner for product reviews and order history tables (0 Jev calls).
 * Every pagination click goes through observe() -> readOnly refuse check -> fresh() -> browser.act().
 */

import type { Actor } from "../agent/outcomes.ts";
import { sleep } from "../core/format.ts";
import { type Action, type Page, StalePage } from "../core/types.ts";

export type SectionKind = "reviews" | "orders";

export interface ScannedRow {
  line: string;
  author?: string;
  title?: string;
}

export interface PaginatedSectionResult {
  scanned: boolean;
  kind: SectionKind;
  rows: number;
  pages: number;
  evidenceText: string;
  /** The scanned rows, one per review or order. */
  items?: ScannedRow[];
  readOnlyDetail?: string;
}

const EXTRACT_REVIEWS_JS = `(() => {
  const list = [...document.querySelectorAll('.review-item, li.item.review-item')];
  return list.map((ri) => {
    const title = (ri.querySelector('.review-title')?.innerText || '').trim();
    const content = (ri.querySelector('.review-content')?.innerText || '').trim();
    const author = (ri.querySelector('.review-author .review-details-value, .review-author')?.innerText || '')
      .replace(/^Review by\\s*/i, '').trim();
    const date = (ri.querySelector('.review-date time, .review-date')?.innerText || '').trim();
    const ratingEl = ri.querySelector('.rating-result[title], [class*="rating-result"]');
    const pctStr = ratingEl?.getAttribute('title') || ratingEl?.querySelector('span')?.innerText || '';
    const pctM = /(\\d+)%/.exec(pctStr);
    const stars = pctM ? (Number(pctM[1]) / 20).toFixed(1) + '/5 stars' : (pctStr || 'unknown');
    return {
      key: title + '|' + author + '|' + date,
      author,
      title,
      line: 'stars=' + stars + ' | author=' + author + ' | title=' + JSON.stringify(title) + ' | date=' + date + ' | body=' + content,
    };
  });
})()`;

const EXTRACT_ORDERS_JS = `(() => {
  return [...document.querySelectorAll('.table-wrapper.orders-history tbody tr')].map((tr) => {
    const text = (tr.innerText || '').replace(/\\s+/g, ' ').trim();
    const link = tr.querySelector('a.action.view')?.getAttribute('href') || '';
    return { key: text, line: text + (link ? ' [url=' + link + ']' : '') };
  });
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
    return { scanned: false, kind, rows: 0, pages: 0, evidenceText: "" };
  }

  const countSelector =
    kind === "reviews" ? ".review-item, li.item.review-item" : ".table-wrapper.orders-history tbody tr";
  const initialCount = Number(
    await browser.evaluate(`document.querySelectorAll(${JSON.stringify(countSelector)}).length`).catch(() => 0),
  );
  if (initialCount === 0) {
    return { scanned: false, kind, rows: 0, pages: 0, evidenceText: "" };
  }

  const startPage = await browser.observe();
  const startUrl = String(startPage.url ?? "");
  const maxPages = kind === "reviews" ? 6 : 5;
  const extractJs = kind === "reviews" ? EXTRACT_REVIEWS_JS : EXTRACT_ORDERS_JS;
  const items: ScannedRow[] = [];
  const seen = new Set<string>();
  let pages = 0;

  for (let p = 0; p < maxPages; p++) {
    pages += 1;
    const extracted = (await browser.evaluate(extractJs)) as (ScannedRow & { key: string })[] | null;
    let added = 0;
    for (const r of extracted ?? []) {
      if (r.key && !seen.has(r.key)) {
        seen.add(r.key);
        const line = kind === "reviews" ? `Review #${items.length + 1} | ${r.line}` : r.line;
        items.push({ line, author: r.author, title: r.title });
        added += 1;
      }
    }
    if (p > 0 && added === 0) break;

    const nextHint = (await browser.evaluate(findNextSelectorJs(kind))) as { label: string; title: string } | null;
    if (!nextHint) break;

    const page = await browser.observe();
    const nextAction = matchNextAction((page.actions ?? []) as Action[], nextHint);
    if (!nextAction) break;

    const clicked = await actClickSafe(browser, page, nextAction, refuse);
    if (!clicked.ok) {
      if (clicked.readOnlyDetail) {
        return {
          scanned: false,
          kind,
          rows: items.length,
          pages,
          evidenceText: "",
          readOnlyDetail: clicked.readOnlyDetail,
        };
      }
      break;
    }
    await sleep(kind === "reviews" ? 700 : 600);
  }

  if (pages > 1) {
    await returnToPageOne(browser, startUrl, kind, refuse);
  }

  const header =
    kind === "reviews"
      ? `=== ALL CUSTOMER REVIEWS SCANNED (${items.length} total across ${pages} pages) ===`
      : `=== ALL ORDER HISTORY SCANNED (${items.length} orders across ${pages} pages) ===`;

  return {
    scanned: true,
    kind,
    rows: items.length,
    pages,
    items,
    evidenceText: `${header}\n${items.map((i) => i.line).join("\n")}`,
  };
}
