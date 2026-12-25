/**
 * Find: the observation lists only so many controls beyond the viewport, so on a long page Jev cannot see the one it
 * needs and scrolls a screen at a time. When it chooses to scroll down such a page, the controls below are ranked by
 * the words they share with what is looked for, and a clear first is scrolled into view. Code only, and only a scroll:
 * whether anything there is pressed is still Jev's choice.
 */

import type { Decision } from "../../core/types.ts";
import type { Attempt } from "../attempt.ts";
import { revealedNewContent, samePage } from "../guards.ts";
import { type Loop, throwIfAborted } from "./context.ts";

/** The observation already offers up to this many controls beyond the viewport, so fewer need no search. */
export const MIN_ROWS = 200;
const MAX_ROWS = 2000;

/** Each control below the viewport as its name and the text around it, with where it is; kept for the reveal. */
export const FIND_ROWS = String.raw`(() => {
  const seen = new Set();
  const rows = [];
  window.__wizFind = [];
  const controls =
    "button, input:not([type=hidden]), select, textarea, a[href], [role=button], " +
    "[role=link], summary, [contenteditable]:not([contenteditable=false]), tr[data-href]";
  const clean = (text) => (text || "").replace(/\s+/g, " ").trim().slice(0, 100);
  const texts = new Map();
  const textOf = (el) => {
    if (!el) return "";
    let value = texts.get(el);
    if (value === undefined) {
      value = clean(el.innerText);
      texts.set(el, value);
    }
    return value;
  };
  for (const element of document.querySelectorAll(controls)) {
    if (
      element.disabled ||
      element.getAttribute("aria-disabled") === "true" ||
      element.closest("[aria-hidden=true], [inert]") ||
      !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    ) {
      continue;
    }
    const top = element.getBoundingClientRect().top;
    if (top < innerHeight) continue;
    let box = element;
    for (
      let depth = 0;
      depth < 4 && box.parentElement && box.parentElement !== document.body && textOf(box).length < 20;
      depth++
    ) {
      box = box.parentElement;
    }
    const name = clean(element.getAttribute("aria-label") || textOf(element.labels?.[0]) || textOf(element));
    const around = textOf(box);
    const text = around.startsWith(name) ? around : name + " " + around;
    if (!text.trim() || seen.has(text)) continue;
    seen.add(text);
    window.__wizFind.push(element);
    rows.push({ text, y: Math.round(top) });
    if (rows.length >= ${MAX_ROWS}) break;
  }
  return { rows, height: innerHeight };
})()`;

export const findReveal = (index: number) =>
  `window.__wizFind?.[${index}]?.scrollIntoView({ block: "center", behavior: "instant" })`;

export type FindRow = { text: string; y: number };

/** Words and numbers; a run of Japanese, which has no spaces, as its pairs of characters. */
function terms(text: string): Set<string> {
  const out: string[] = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const run of text.match(/[\u3040-\u30ff\u4e00-\u9fff]+/g) ?? []) {
    for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2));
  }
  return new Set(out);
}

/**
 * The row to go to: the one sharing the most with `wanted`, a word counting for more the fewer rows have it. Null when
 * nothing is shared, or when rows as good as the first are more than a screen apart and so name no single place.
 */
export function bestRow(wanted: string, rows: FindRow[], screen: number): number | null {
  const words = rows.map((row) => terms(row.text));
  const having = new Map<string, number>();
  for (const set of words) for (const word of set) having.set(word, (having.get(word) ?? 0) + 1);
  const asked = [...terms(wanted)];
  const scores = words.map((set) =>
    asked.reduce(
      (sum, word) => sum + (set.has(word) ? Math.log((rows.length + 1) / (having.get(word) as number)) : 0),
      0,
    ),
  );
  const top = Math.max(0, ...scores);
  if (top === 0) return null;
  const first = scores.findIndex((score) => score === top);
  const spread = rows.some((row, i) => scores[i] === top && Math.abs(row.y - rows[first].y) > screen);
  return spread ? null : first;
}

/** The searches already made, so that the same one is not repeated at every scroll. */
const asked = new WeakMap<Attempt, Set<string>>();

/** What is looked for: the items that can be worked on now, else the goal. */
function wanted({ run, checklist }: Loop): string {
  const items = checklist?.readyItems().map((item) => item.what) ?? [];
  return items.length ? items.join("; ") : run.plan.goal;
}

/** True when the page was scrolled to the best match instead of the chosen scroll. */
export async function findInstead(loop: Loop, decision: Decision): Promise<boolean> {
  const { run, options } = loop;
  const { browser, recorder, page, number: attempt } = run;
  if (decision.operation !== "SCROLL_DOWN" || !browser.evaluate) return false;
  const query = wanted(loop);
  const key = `${page.url}\n${query}`;
  const done = asked.get(run) ?? new Set<string>();
  if (done.has(key)) return false;
  throwIfAborted(options.signal);
  const freshBeforeScan = await browser.fresh(page);
  throwIfAborted(options.signal);
  if (!freshBeforeScan) return false;
  const found = (await browser.evaluate(FIND_ROWS)) as { rows: FindRow[]; height: number } | null | undefined;
  throwIfAborted(options.signal);
  if (!found || found.rows.length <= MIN_ROWS) return false;
  const best = bestRow(query, found.rows, found.height);
  if (best !== null) {
    const freshBeforeReveal = await browser.fresh(page);
    throwIfAborted(options.signal);
    if (!freshBeforeReveal) return false;
  }
  asked.set(run, done.add(key));
  recorder.event("find", {
    attempt,
    rows: found.rows.length,
    target: best === null ? null : found.rows[best].text.slice(0, 80),
  });
  if (best === null) return false;
  await browser.evaluate(findReveal(best));
  throwIfAborted(options.signal);
  const next = await browser.observe();
  throwIfAborted(options.signal);
  run.page = next;
  run.onChange(run.page);
  if (!samePage(next, page) && revealedNewContent(page, next)) {
    loop.checklist?.releaseLastFocus();
  }
  return true;
}
