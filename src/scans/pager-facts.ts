/** The pager parts around a list, read in the page: regions, number sequences, prev/next and
 * load-more controls with their off state, a tied stated total, and an inner scroll box. */

import type { Actor } from "../agent/outcomes.ts";

/** What the page around a list says about its pager, load-more control and stated total. */
export interface PagerFacts {
  currentPage: number | null;
  maxPage: number | null;
  numbers: number[];
  hasNumberSequence: boolean;
  hasPagerRegion: boolean;
  hasPrev: boolean;
  prevDisabled: boolean;
  hasNextShape: boolean;
  nextDisabled: boolean;
  hasUnknownAfterCurrent: boolean;
  hasLoadMore: boolean;
  loadMoreDisabled: boolean;
  /** Any pager-like part at all: a number sequence, a pager region, a next-shaped or load-more control. */
  partsPresent: boolean;
  statedTotal: number | null;
  innerScroll: { found: boolean; atTop: boolean; atBottom: boolean };
}

const asFacts = (raw: unknown): PagerFacts | null => {
  if (!raw || typeof raw !== "object") return null;
  const f = raw as Partial<PagerFacts>;
  if (typeof f.partsPresent !== "boolean" || typeof f.hasNextShape !== "boolean") return null;
  return {
    currentPage: typeof f.currentPage === "number" ? f.currentPage : null,
    maxPage: typeof f.maxPage === "number" ? f.maxPage : null,
    numbers: Array.isArray(f.numbers) ? f.numbers.filter((n): n is number => typeof n === "number") : [],
    hasNumberSequence: Boolean(f.hasNumberSequence),
    hasPagerRegion: Boolean(f.hasPagerRegion),
    hasPrev: Boolean(f.hasPrev),
    prevDisabled: Boolean(f.prevDisabled),
    hasNextShape: f.hasNextShape,
    nextDisabled: Boolean(f.nextDisabled),
    hasUnknownAfterCurrent: Boolean(f.hasUnknownAfterCurrent),
    hasLoadMore: Boolean(f.hasLoadMore),
    loadMoreDisabled: Boolean(f.loadMoreDisabled),
    partsPresent: f.partsPresent,
    statedTotal: typeof f.statedTotal === "number" ? f.statedTotal : null,
    innerScroll: {
      found: Boolean(f.innerScroll?.found),
      atTop: f.innerScroll ? f.innerScroll.atTop !== false : true,
      atBottom: f.innerScroll ? f.innerScroll.atBottom !== false : true,
    },
  };
};

/**
 * The pager facts of the current page, or null when the browser cannot tell (no evaluate, odd reply).
 * `onFail` hears of a page that threw on being read: that proves nothing about the end of the list.
 */
export async function readPagerFacts(browser: Actor, onFail?: () => void): Promise<PagerFacts | null> {
  if (!browser.evaluate) return null;
  try {
    return asFacts(await browser.evaluate(PAGER_FACTS_JS));
  } catch {
    onFail?.();
    return null;
  }
}

/** Scrolls a list's inner scroll box down one screen. Null when there is no such box or no evaluate. */
export async function scrollInnerBox(browser: Actor): Promise<{ found: boolean; atBottom: boolean } | null> {
  if (!browser.evaluate) return null;
  try {
    const raw = (await browser.evaluate(SCROLL_INNER_BOX_JS)) as { found?: unknown; atBottom?: unknown } | null;
    if (!raw || typeof raw !== "object" || typeof raw.found !== "boolean") return null;
    return { found: raw.found, atBottom: raw.atBottom !== false };
  } catch {
    return null;
  }
}

/** Rolls a list's inner scroll box back to its top. Null when there is no such box or no evaluate. */
export async function resetInnerScroll(browser: Actor): Promise<{ found: boolean; atTop: boolean } | null> {
  if (!browser.evaluate) return null;
  try {
    const raw = (await browser.evaluate(RESET_INNER_SCROLL_JS)) as { found?: unknown; atTop?: unknown } | null;
    if (!raw || typeof raw !== "object" || typeof raw.found !== "boolean") return null;
    return { found: raw.found, atTop: raw.atTop !== false };
  } catch {
    return null;
  }
}

/**
 * Reads the pager parts that sit next to the list (same frame, near the rows): a pager
 * region, a number sequence with its current page, prev/next-shaped and load-more
 * controls (with their off state), a tied stated total, and an inner scroll box.
 * Marked `__pagerFacts` so fake browsers in tests can recognise the script.
 */
const PAGER_FACTS_JS = `(() => {
  const SEP = "__pagerFacts";
  void SEP;
  const visible = (el) => {
    if (!el || !el.getClientRects?.().length) return false;
    const s = getComputedStyle(el);
    return s.display !== "none" && s.visibility !== "hidden";
  };
  const OFF = ':disabled, [disabled], [aria-disabled="true"], [data-disabled="true"], .disabled, .is-disabled';
  const isOff = (el) => Boolean(el && (el.matches?.(OFF) || el.parentElement?.matches?.(OFF)));
  const norm = (s) => String(s || "").replace(/\\s+/g, " ").trim();
  const labelOf = (el) => norm(el.innerText || el.getAttribute("aria-label") || el.getAttribute("title") || "");
  const rowSel = 'table tr, [role="row"], article, .card, .item, [role="listitem"], main li';
  const rows = [...document.querySelectorAll(rowSel)].filter(visible).slice(0, 400);
  const firstRow = rows[0] || null;
  let listRect = null;
  for (const r of rows) {
    const b = r.getBoundingClientRect();
    if (!listRect) listRect = { top: b.top, bottom: b.bottom };
    else { listRect.top = Math.min(listRect.top, b.top); listRect.bottom = Math.max(listRect.bottom, b.bottom); }
  }
  const scope = firstRow?.closest("main, section, article") || document.body;
  const nearList = (el) => {
    if (!listRect || !visible(el)) return false;
    const b = el.getBoundingClientRect();
    const span = Math.max(800, listRect.bottom - listRect.top);
    return b.bottom >= listRect.top - span && b.top <= listRect.bottom + span;
  };
  const pagerRegionSel = 'nav[aria-label*="pag" i], [role="navigation"][aria-label*="pag" i], .pagination, .pager, .pages, [class*="pagination"]';
  const inScope = (el) => {
    if (!scope.contains(el) && el !== scope) return false;
    if (!nearList(el)) return false;
    // A pager region is a part wherever the list's own chrome exclusions would hide a row.
    if (el.matches?.(pagerRegionSel) || el.closest?.(pagerRegionSel)) return true;
    return !el.closest("aside, header, footer, [role='complementary']");
  };
  const controls = [...scope.querySelectorAll('a[href], button, [role="button"], [role="link"]')].filter(inScope);
  const regions = [...scope.querySelectorAll(pagerRegionSel)].filter(inScope);
  const nextRe = /^(?:(?:(?:page\\s+)?next(?:\\s+page)?|page next|次のページ|次へ|次)(?:\\s*[→>»›])?|›|»|>|→)$/i;
  const prevRe = /^(?:previous(?:\\s+page)?|prev(?:ious)?|前のページ|前へ|前|‹|«|<)$/i;
  const moreRe = /^(?:load more|show more|view more|もっと見る|さらに表示).*$/i;
  let hasNextShape = false, nextDisabled = false, hasPrev = false, prevDisabled = false;
  let hasLoadMore = false, loadMoreDisabled = false;
  for (const el of controls) {
    const label = labelOf(el);
    const relNext = el.getAttribute?.("rel") === "next";
    const inRegion = Boolean(el.closest(pagerRegionSel));
    // A bare "›"/"Next" far from any pager region is a carousel's; near the list it stands as next.
    if (relNext && (inRegion || nearList(el))) { hasNextShape = true; if (isOff(el)) nextDisabled = true; }
    else if (nextRe.test(label)) { hasNextShape = true; if (isOff(el)) nextDisabled = true; }
    if (prevRe.test(label)) { hasPrev = true; if (isOff(el)) prevDisabled = true; }
    if (moreRe.test(label)) { hasLoadMore = true; if (isOff(el)) loadMoreDisabled = true; }
  }
  // Number sequences: numeric controls sharing one parent.
  let numbers = [], currentPage = null, hasUnknownAfterCurrent = false;
  const byParent = new Map();
  for (const el of controls) {
    const t = labelOf(el);
    if (!/^\\d+$/.test(t)) continue;
    const list = byParent.get(el.parentElement) || [];
    list.push(el);
    byParent.set(el.parentElement, list);
  }
  for (const list of byParent.values()) {
    if (list.length < 2) continue;
    const nums = list.map((el) => Number(labelOf(el)));
    if (nums.length > numbers.length) numbers = nums;
    for (const el of list) {
      const cur = el.getAttribute?.("aria-current");
      if (cur === "page" || cur === "true") {
        currentPage = Number(labelOf(el));
        const idx = list.indexOf(el);
        for (const after of list.slice(idx + 1)) {
          if (!isOff(after) && /^(?:…|\\.\\.\\.|›|»|>|→)$/.test(labelOf(after))) hasUnknownAfterCurrent = true;
        }
        // Unknown controls after the current number may also be siblings outside the numeric run.
        const sibs = [...(el.parentElement?.children || [])];
        for (const after of sibs.slice(sibs.indexOf(el) + 1)) {
          if (!/^\\d+$/.test(labelOf(after)) && !isOff(after) && /^(?:…|\\.\\.\\.|›|»|>|→)$/.test(labelOf(after))) hasUnknownAfterCurrent = true;
        }
      }
    }
  }
  const hasNumberSequence = numbers.length >= 2;
  const maxPage = hasNumberSequence ? Math.max(...numbers) : null;
  let statedTotal = null;
  const scopeText = (scope.innerText || "").slice(0, 20000);
  const tm = /全\\s*(\\d{1,3}(?:,\\d{3})+|\\d+)\\s*件|(\\d{1,3}(?:,\\d{3})+|\\d+)\\s*(?:(?:results|items)\\b(?!\\s*(?:per\\b|\\/))|件の結果)/i.exec(scopeText);
  if (tm) statedTotal = Number((tm[1] || tm[2]).replace(/,/g, ""));
  // An inner scroll box holding the rows.
  let innerScroll = { found: false, atTop: true, atBottom: true };
  for (let el = firstRow; el && el !== document.body; el = el.parentElement) {
    const overflowY = getComputedStyle(el).overflowY;
    if ((overflowY === "auto" || overflowY === "scroll") && el.scrollHeight > el.clientHeight + 4) {
      innerScroll = {
        found: true,
        atTop: el.scrollTop <= 4,
        atBottom: el.scrollTop + el.clientHeight >= el.scrollHeight - 4,
      };
      break;
    }
  }
  const partsPresent = Boolean(hasNumberSequence || regions.length || hasNextShape || hasLoadMore);
  return {
    currentPage, maxPage, numbers, hasNumberSequence,
    hasPagerRegion: regions.length > 0,
    hasPrev, prevDisabled, hasNextShape, nextDisabled, hasUnknownAfterCurrent,
    hasLoadMore, loadMoreDisabled, partsPresent, statedTotal, innerScroll,
  };
})()`;

/** The first list row that is shown: a hidden template row sits in no scroll box. */
const FIRST_SHOWN_ROW_JS = `const firstRow = [...document.querySelectorAll('table tr, [role="row"], article, .card, .item, [role="listitem"], main li')]
    .find((el) => el.getClientRects().length && getComputedStyle(el).visibility !== "hidden") || null;`;

/** Scrolls the box holding the first list row down one screen, and says whether its bottom is reached. */
const SCROLL_INNER_BOX_JS = `(() => {
  const SEP = "__innerScrollDown";
  void SEP;
  ${FIRST_SHOWN_ROW_JS}
  for (let el = firstRow; el && el !== document.body; el = el.parentElement) {
    const overflowY = getComputedStyle(el).overflowY;
    if ((overflowY === "auto" || overflowY === "scroll") && el.scrollHeight > el.clientHeight + 4) {
      el.scrollBy({ top: Math.max(100, Math.floor(el.clientHeight * 0.7)), behavior: "instant" });
      return { found: true, atBottom: el.scrollTop + el.clientHeight >= el.scrollHeight - 4 };
    }
  }
  return { found: false, atBottom: true };
})()`;

/** Rolls the scroll box holding the first list row back to its top, and says whether it is there. */
const RESET_INNER_SCROLL_JS = `(() => {
  const SEP = "__resetInnerScroll";
  void SEP;
  ${FIRST_SHOWN_ROW_JS}
  for (let el = firstRow; el && el !== document.body; el = el.parentElement) {
    const overflowY = getComputedStyle(el).overflowY;
    if ((overflowY === "auto" || overflowY === "scroll") && el.scrollHeight > el.clientHeight + 4) {
      el.scrollTo({ top: 0, behavior: "instant" });
      return { found: true, atTop: el.scrollTop <= 4 };
    }
  }
  return { found: false, atTop: true };
})()`;
