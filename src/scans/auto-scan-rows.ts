/** In-page script that reads the rows of a list: tables, ARIA rows, cards and list items. */

import type { ScannedListSummary } from "../core/types.ts";

const MAX_READ_ITEMS = 500;
const MAX_READ_CHARS = 40_000;

/** Formats scanned rows into a bounded list payload for `DoResult.list`. */
export function formatScannedList(
  rows: readonly { text: string; inFeatured: boolean }[],
  complete: boolean,
  pages: number,
): ScannedListSummary {
  const nonFeatured = rows.filter((r) => !r.inFeatured);
  const pool = nonFeatured.length ? nonFeatured : rows;
  const items: string[] = [];
  let chars = 0;
  let truncated = false;
  for (const row of pool) {
    const line = row.text.trim();
    if (!line) continue;
    if (items.length >= MAX_READ_ITEMS || chars + line.length > MAX_READ_CHARS) {
      truncated = true;
      break;
    }
    items.push(line);
    chars += line.length + 1;
  }
  return { complete, pages, count: pool.length, items, ...(truncated ? { truncated } : {}) };
}

export const EXTRACT_ROWS_JS = `(() => {
  const out = [], seen = new Set(), scrollY = Math.round(window.scrollY || 0), url = location.href;
  const parseRow = (el) => {
    const r = el?.getBoundingClientRect();
    if (!r || (r.width === 0 && r.height === 0)) return null;
    const text = (el.innerText || '').replace(/\\s+/g, ' ').trim();
    if (!text || text.length < 4 || text.length > 400 || el.querySelector('tr, [role="row"]')) return null;
    const pm = /[€$£]\\s*(\\d+(?:\\.\\d+)?)/.exec(text), sm = /(\\d+(?:\\.\\d+)?)\\s*(GB|TB)\\b/i.exec(text);
    if (!pm && !sm) return null;
    const btn = el.querySelector('button, a');
    const buttonText = btn ? (btn.innerText || '').replace(/\\s+/g, ' ').trim() : null;
    const inFeatured = Boolean(el.closest('.featured, [data-featured]')) || /\\(featured\\)|^featured:/i.test((buttonText || '') + ' ' + text);
    const fc = el.querySelector('td, [role="cell"], h2, h3, h4, strong, .name, span');
    let name = (fc ? fc.innerText : '').replace(/\\s+/g, ' ').trim();
    if (!name || /^[€$£\\d]/.test(name)) name = text.split(/\\s+[€$£\\d]/)[0].trim();
    name = name.replace(/^Featured:\\s*/i, '').trim();
    if (!name || /^(plan|name|storage|monthly price)$/i.test(name)) return null;
    const price = pm ? Number(pm[1]) : null, storageGb = sm ? Number(sm[1]) * (sm[2].toUpperCase() === 'TB' ? 1024 : 1) : null;
    const key = name.toLowerCase() + '|' + storageGb + '|' + price;
    if (seen.has(key)) return null;
    seen.add(key);
    return { key, name, text, price, storageGb, buttonText, pageUrl: url, scrollY: Math.max(0, Math.round(scrollY + r.top - 120)), inFeatured };
  };
  for (const el of document.querySelectorAll('table tr, [role="row"]')) { if (!el.querySelector('th, [role="columnheader"]')) { const p = parseRow(el); if (p) out.push(p); } }
  if (out.length < 2) { for (const el of document.querySelectorAll('article, li, .card, .item, [role="listitem"]')) { const p = parseRow(el); if (p) out.push(p); } }
  return { rows: out, scrollY, scrollHeight: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight), innerHeight: window.innerHeight };
})()`;
