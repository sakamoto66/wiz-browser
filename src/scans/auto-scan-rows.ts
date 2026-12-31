/** In-page script that reads the rows of a list: tables, ARIA rows, cards and list items. */

import type { Action, ScannedListSummary } from "../core/types.ts";

const PAGE_SIZE_FIELD_RE = /\b(per\s+page|limiter|items?\s+per|show)\b/i;

/** Returns a page-size `<select>` option that increases items per page (up to 100), or null if none exists. */
export function findLargerPageSizeSelect(actions: Action[]): Action | null {
  let best: { action: Action; size: number } | null = null;
  for (const a of actions) {
    if (a.kind !== "select") continue;
    const raw = String(a.label ?? "");
    const idx = raw.lastIndexOf(" → ");
    if (idx < 0) continue;
    const field = raw.slice(0, idx).trim();
    const opt = raw.slice(idx + 3).trim();
    if (!PAGE_SIZE_FIELD_RE.test(field) || !/^\d{2,3}$/.test(opt)) continue;
    const size = Number(opt);
    const current = Number(String(a.current_value ?? "").trim());
    if (size < 10 || size > 100 || (Number.isFinite(current) && size <= current)) continue;
    if (!best || size > best.size) best = { action: a, size };
  }
  return best?.action ?? null;
}

export interface ScannedRow {
  key: string;
  name: string;
  text: string;
  price: number | null;
  /** It shows a price that could not be read for certain, such as 1.299,00. */
  priceUnread?: boolean;
  storageGb: number | null;
  buttonText: string | null;
  href?: string | null;
  pageUrl: string;
  scrollY: number;
  inFeatured: boolean;
  /** The observed elements inside the row, read only for the row asked for by `nodesOf`. */
  nodes?: number[];
}

// Beside the control that takes a row there is often one that only marks it. Each kind: its label, and the words of a
// goal that asks for it. "Compare the plans and pick the cheapest" asks for no compare button.
const ROW_MARKS = [
  [/wish ?list|favou?rite|お気に入り|^[♡♥❤☆★]\uFE0F?$/iu, /wish ?list|favou?rite|お気に入り|[♡♥❤☆★]/iu],
  [/compare|比較/i, /\bto (?:the )?compar|\bcompar\w* list|比較(?:リスト|表|対象|に(?:追加|入れ))/i],
];
const marksRow = (label: string, goal: string) =>
  ROW_MARKS.some(([mark, asked]) => mark.test(label.trim()) && !asked.test(goal));

/** The control that takes the chosen row, or none: a control outside the row may take another item. */
export function findLowestAction(actions: Action[], best: ScannedRow, goal = ""): Action | undefined {
  const clicks = actions.filter((a) => a.kind === "click" && !marksRow(String(a.label ?? ""), goal));
  const btn = best.buttonText ?? "";
  const named = clicks.filter((a) => btn && String(a.label ?? "").trim() === btn);
  if (!best.nodes) return named.length === 1 ? named[0] : undefined;
  const inRow = clicks.filter((a) => best.nodes?.includes(a.node));
  const nameLower = best.name.toLowerCase();
  return (
    inRow.find((a) => named.includes(a)) ??
    inRow.find((a) =>
      String(a.label ?? "")
        .toLowerCase()
        .includes(nameLower),
    ) ??
    (inRow.length === 1 ? inRow[0] : undefined)
  );
}

export function filterCollectMatches(pool: ScannedRow[], goal: string): string[] {
  const storageReq = /\b(\d+(?:\.\d+)?)\s*(GB|TB)\b/i.exec(goal);
  const ltPriceReq = /\b(?:less than|under|below)\s*[€$£]\s*(\d+(?:\.\d+)?)/i.exec(goal);
  const ltePriceReq = /\b(?:at most|up to|<=)\s*[€$£]\s*(\d+(?:\.\d+)?)/i.exec(goal);
  if (storageReq && (ltPriceReq || ltePriceReq)) {
    const reqGb = Number(storageReq[1]) * (storageReq[2].toUpperCase() === "TB" ? 1024 : 1);
    const maxPrice = Number((ltPriceReq ?? ltePriceReq)?.[1] ?? 0);
    const okPrice = (p: number) => (ltPriceReq ? p < maxPrice : p <= maxPrice);
    return [
      ...new Set(pool.filter((r) => r.storageGb === reqGb && r.price !== null && okPrice(r.price)).map((r) => r.name)),
    ];
  }
  return [];
}

const MAX_READ_ITEMS = 500;
const MAX_READ_CHARS = 40_000;

/** Formats scanned rows into a bounded list payload for `DoResult.list`. */
export function formatScannedList(
  rows: readonly { text: string; inFeatured: boolean; href?: string | null }[],
  complete: boolean,
  pages: number,
): ScannedListSummary {
  const nonFeatured = rows.filter((r) => !r.inFeatured);
  const pool = nonFeatured.length ? nonFeatured : rows;
  const items: string[] = [];
  let chars = 0;
  let truncated = false;
  for (const row of pool) {
    const base = row.text.trim();
    if (!base) continue;
    const line = row.href && !base.includes(row.href) ? `${base} [${row.href}]` : base;
    if (items.length >= MAX_READ_ITEMS || chars + line.length > MAX_READ_CHARS) {
      truncated = true;
      break;
    }
    items.push(line);
    chars += line.length + 1;
  }
  return { complete, pages, count: pool.length, items, ...(truncated ? { truncated } : {}) };
}

const CHROME_SELECTOR =
  'nav, header, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"], [role="complementary"], .sidebar, .breadcrumbs, .breadcrumb, .pages, .pagination, .pager, .toolbar, .site-footer';

export const HAS_SCANNABLE_LIST_JS = `(() => {
  const CHROME = ${JSON.stringify(CHROME_SELECTOR)};
  const rows = [...document.querySelectorAll('table tr, [role="row"], article, .card, .item, [role="listitem"]')].filter((el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    return el.matches('table tr, [role="row"]') || !el.closest(CHROME);
  });
  const text = document.body.innerText || '';
  const hasPrices = (text.match(/[€$£¥]\\s*\\d{1,3}(?:,\\d{3})*(?:\\.\\d+)?|[€$£¥]\\s*\\d+/g) || []).length >= 2;
  const hasStorage = (text.match(/\\d+\\s*(GB|TB)/gi) || []).length >= 2;
  let hasRepeatedCards = false;
  for (const parent of document.querySelectorAll('main, section, ol, ul, div')) {
    if (parent.closest(CHROME)) continue;
    const byTag = new Map();
    for (const child of parent.children) {
      if (!['DIV', 'LI', 'ARTICLE', 'SECTION'].includes(child.tagName)) continue;
      const r = child.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      const t = (child.innerText || '').trim();
      if (t.length < 15 || t.length > 800 || !child.querySelector('a[href], h1, h2, h3, h4')) continue;
      byTag.set(child.tagName, (byTag.get(child.tagName) || 0) + 1);
    }
    for (const n of byTag.values()) {
      if (n >= 3) { hasRepeatedCards = true; break; }
    }
    if (hasRepeatedCards) break;
  }
  return {
    count: rows.length,
    hasPrices,
    hasStorage,
    hasVirtualBox: Boolean(document.querySelector('[role="rowgroup"], [role="table"]')),
    hasRepeatedCards,
  };
})()`;

/** Builds the in-page row/card extraction script. `requireMetric: false` allows generic card/grid lists in `read_list`. */
export function extractRowsScript(options: { requireMetric?: boolean; nodesOf?: string } = {}): string {
  const requireMetric = options.requireMetric ?? true;
  return `(() => {
  const REQUIRE_METRIC = ${JSON.stringify(requireMetric)};
  const NODES_OF = ${JSON.stringify(options.nodesOf ?? null)};
  const CHROME = ${JSON.stringify(CHROME_SELECTOR)};
  const out = [], seen = new Set(), scrollY = Math.round(window.scrollY || 0), url = location.href;
  // The number as written, or null. A struck-out price is the old one, so it is left out.
  const priceText = (el, text) => {
    const OLD = 's, del, strike';
    let shown = text;
    if (el.querySelector(OLD)) {
      shown = '';
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const parent = walker.currentNode.parentElement;
        if (parent.closest(OLD + ', script, style') || !parent.getClientRects().length) continue;
        const part = walker.currentNode.data;
        // The cents of a price ($12 and .99, or a raised 99) stay with it; any other part, such as a badge, stays apart.
        const cents = /^[.,](?:\\d|$)/.test(part) || (/\\d[.,]$/.test(shown) && /^\\d/.test(part))
          || (/\\d$/.test(shown) && /^\\d\\d$/.test(part) && Boolean(parent.closest('sup')));
        shown += (cents ? '' : ' ') + part;
      }
    }
    const pm = /[€$£¥]\\s*(\\d[\\d.,]*)/.exec(shown);
    return pm ? pm[1].replace(/[.,]+$/, '') : null;
  };
  const parsePrice = (written) =>
    written !== null && /^(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?$/.test(written) ? Number(written.replace(/,/g, '')) : null;
  // A free plan among priced ones: the lowest price, though it is not written as one.
  const saysFree = (el) => [...el.querySelectorAll('*')].some((node) =>
    !node.children.length && /^(?:free|無料)$/i.test(node.textContent.trim()) && node.getClientRects().length);
  // Elements too long for a row or free, the element of each row taken, and the rows taken though short.
  const unread = [], elements = new Map(), short = new Set();
  // In one list: side by side, or each alone in a wrapper such as a grid column. Two columns of a page are not one list,
  // nor is a <div> of another class beside the rows, such as an introduction.
  const alone = (el) => [...el.parentElement.children].filter((one) => one.tagName === el.tagName).length === 1;
  const inOneList = (a, b) => {
    const [p, q] = [a.parentElement, b.parentElement];
    if (!p || !q || a.tagName !== b.tagName) return false;
    if (a.tagName === 'DIV' && (a.className || b.className) && ![...a.classList].some((name) => b.classList.contains(name))) return false;
    return p === q || (p.parentElement === q.parentElement && p.tagName === q.tagName && p.className === q.className
      && (p.tagName === 'TBODY' || (alone(a) && alone(b))));
  };
  const pickName = (el, text) => {
    const selectors = [
      'h1, h2, h3, h4, .product-item-link, a[title], [class*="title"], [class*="name"], strong',
      'th, td, [role="cell"]',
      'a[href], span',
    ];
    for (const sel of selectors) {
      for (const node of el.querySelectorAll(sel)) {
        const cand = (node.innerText || node.getAttribute?.('title') || '').replace(/\\s+/g, ' ').trim();
        if (node.tagName === 'TH' && /^#?\\d+$/.test(cand)) continue; // A row number.
        if (cand && cand.length >= 2 && !/^[€$£¥\\d.,\\s%]+$/.test(cand) && !/^rating:?$/i.test(cand)) return cand.slice(0, 140);
      }
    }
    const split = text.split(/\\s+[€$£¥\\d]/)[0].trim();
    return (split || text).slice(0, 140);
  };
  const parseRow = (el, allowChrome = false, rowSeen = seen) => {
    if (!allowChrome && el.closest?.(CHROME)) return null;
    const r = el?.getBoundingClientRect();
    if (!r || (r.width === 0 && r.height === 0)) return null;
    const text = (el.innerText || '').replace(/\\s+/g, ' ').trim();
    if (!text || text.length < 4 || el.querySelector('tr, [role="row"]')) return null;
    if (text.length > 800) {
      if (!REQUIRE_METRIC || /[€$£¥]\\s*\\d/.test(text)) unread.push(el);
      return null;
    }
    const written = priceText(el, text);
    const price = parsePrice(written);
    const priceUnread = price === null && /[€$£¥]\\s*\\d/.test(text);
    if (REQUIRE_METRIC && price === null && !priceUnread && saysFree(el)) unread.push(el);
    const sm = /(\\d+(?:\\.\\d+)?)\\s*(GB|TB)\\b/i.exec(text);
    const unmeasured = price === null && !priceUnread && !sm;
    if (REQUIRE_METRIC && unmeasured) return null;
    // One cell across a table of columns, with nothing to open or buy, is a notice such as a loading row.
    if (unmeasured && el.tagName === 'TR' && el.cells.length === 1 && !el.querySelector('a[href], button')
      && (el.cells[0].colSpan > 1 || [...(el.closest('table')?.rows ?? [])].some((row) => row.cells.length > 1))) return null;
    if (!REQUIRE_METRIC && unmeasured) {
      // A short text is mostly a menu entry, but not in a row of several cells.
      if ((text.length < 12 && !(el.cells?.length > 1)) || !el.querySelector('a[href], h1, h2, h3, h4, td, [role="cell"]')) return null;
    }
    const btn = el.querySelector('button, a');
    const buttonText = btn ? (btn.innerText || '').replace(/\\s+/g, ' ').trim() : null;
    const inFeatured = Boolean(el.closest('.featured, [data-featured]')) || /\\(featured\\)|^featured:/i.test((buttonText || '') + ' ' + text);
    let name = pickName(el, text).replace(/^Featured:\\s*/i, '').trim();
    if (!name || /^(plan|name|storage|monthly price)$/i.test(name)) return null;
    const storageGb = sm ? Number(sm[1]) * (sm[2].toUpperCase() === 'TB' ? 1024 : 1) : null;
    const key = price !== null || priceUnread || storageGb !== null
      ? name.toLowerCase() + '|' + storageGb + '|' + (priceUnread ? written : price)
      : name.toLowerCase() + '|' + text.slice(0, 80).toLowerCase();
    if (rowSeen.has(key)) return null;
    rowSeen.add(key);
    const itemLink = el.querySelector('.product-item-link[href], h1 a[href], h2 a[href], h3 a[href], h4 a[href], a[href]');
    let href = null;
    if (itemLink) {
      try {
        const u = new URL(itemLink.getAttribute('href') || '', url);
        if ((u.protocol === 'http:' || u.protocol === 'https:') && u.origin === location.origin) href = u.href;
      } catch {}
    }
    const nodes = key === NODES_OF
      ? { nodes: [...(window.__browserLab?.nodes ?? [])].filter(([, node]) => el.contains(node)).map(([id]) => id) }
      : {};
    const row = { key, name, text, price, ...(priceUnread ? { priceUnread } : {}), storageGb, buttonText, href, pageUrl: url, scrollY: Math.max(0, Math.round(scrollY + r.top - 120)), inFeatured, ...nodes };
    elements.set(row, el);
    if (unmeasured && text.length < 12) short.add(row);
    return row;
  };
  // A row named by a <th> below rows without one is their total, unless the table groups its rows by a <th> across several.
  // A row without any number is no such row but a header written in <td>.
  const plainFrom = new Map();
  const isTotal = (el) => {
    const table = el.closest('table');
    if (!plainFrom.has(table)) {
      const rows = [...table.rows];
      const grouped = rows.some((row) => row.querySelector('td') && [...row.cells].some((c) => c.tagName === 'TH' && c.rowSpan > 1));
      // The first row of several cells may be the header, whatever it is written in.
      const wide = rows.filter((row) => row.cells.length > 1 && !row.closest('thead'));
      const plain = grouped ? undefined : wide.slice(1).find((row) => !row.querySelector('th') && /\\d/.test(row.innerText));
      plainFrom.set(table, plain ? plain.rowIndex : Infinity);
    }
    return el.rowIndex > plainFrom.get(table);
  };
  // A row named by one <th> is an item. With two cells it is a name and its value, as in a specification table.
  const isItemRow = (el) => {
    const heads = el.querySelectorAll('th, [role="columnheader"]');
    return !heads.length || (heads.length === 1 && heads[0].tagName === 'TH' && el.cells?.length > 2 && !el.closest('thead, tfoot')
      && Boolean(el.querySelector('td')) && heads[0].innerText.trim() !== '' && !isTotal(el));
  };
  for (const el of document.querySelectorAll('table tr, [role="row"]')) {
    if (isItemRow(el)) { const p = parseRow(el, true); if (p) out.push(p); }
  }
  // A table of short rows only, such as a calendar beside the list, is not the list.
  const tableOf = (row) => elements.get(row).closest('table');
  const lists = new Set(out.filter((row) => !short.has(row)).map(tableOf));
  out.splice(0, out.length, ...out.filter((row) => !short.has(row) || lists.has(tableOf(row))));
  if (out.length < 2) {
    for (const el of document.querySelectorAll('article, li, .card, .item, [role="listitem"]')) {
      if (el.tagName === 'LI' && el.querySelector('li')) continue;
      if (el.querySelector('article, .card, [role="listitem"]')) continue;
      if (el.parentElement?.closest('article, .card, [role="listitem"]')) continue;
      const p = parseRow(el, false);
      if (p) out.push(p);
    }
  }
  if (out.length < 2) {
    let bestRows = [];
    for (const parent of document.querySelectorAll('main, section, ol, ul, div')) {
      if (parent.closest(CHROME)) continue;
      const byTag = new Map();
      for (const child of parent.children) {
        if (!['DIV', 'LI', 'ARTICLE', 'SECTION', 'A'].includes(child.tagName)) continue;
        const list = byTag.get(child.tagName) || [];
        list.push(child);
        byTag.set(child.tagName, list);
      }
      for (const group of byTag.values()) {
        if (group.length < 3 || group.length <= bestRows.length) continue;
        const localSeen = new Set();
        const cand = [];
        for (const child of group) {
          const p = parseRow(child, false, localSeen);
          if (p) cand.push(p);
        }
        if (cand.length >= 3 && cand.length > bestRows.length) bestRows = cand;
      }
    }
    if (bestRows.length >= 3) {
      out.length = 0;
      for (const p of bestRows) out.push(p);
    }
  }
  const leftOut = unread.some((el) => out.some((row) => inOneList(el, elements.get(row))));
  return { rows: out, leftOut, scrollY, scrollHeight: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight), innerHeight: window.innerHeight };
})()`;
}
