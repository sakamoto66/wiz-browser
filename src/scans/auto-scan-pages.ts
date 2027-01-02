/** Tells which page of a paginated list is showing, and whether a press of Next turned it. */

import { type Actor, READ_ONLY } from "../agent/outcomes.ts";
import type { ScanPressGate } from "../agent/press-scan.ts";
import { becameOther } from "../browser/freshness.ts";
import { sleep } from "../core/format.ts";
import type { Action, Page } from "../core/types.ts";
import { MUTATING_PRESS_KINDS, StalePage } from "../core/types.ts";
import type { ScannedRow } from "./auto-scan-rows.ts";

/** How long to wait for the rows of the next page after pressing Next. */
const NEXT_PAGE_MS = 3000;

export const findAct = (page: Page, pred: (a: Action) => boolean): Action | undefined =>
  ((page.actions ?? []) as Action[]).find(pred);

export interface ListPage {
  sig: string;
  keys: string[];
}

/** Which list page this is: by its rows, since pages often share their address and their heading. */
export async function readListPage(browser: Actor, extractJs: string): Promise<ListPage> {
  const page = await browser.observe();
  const rows = ((await browser.evaluate?.(extractJs)) as { rows: ScannedRow[] } | null)?.rows ?? [];
  const keys = rows.map((r) => r.key);
  const content = keys.length ? keys.join("\n") : String(page.text ?? "");
  return { sig: `${String(page.url ?? "")}|${content}`, keys };
}

/** Rows left or a batch arrived. One row added beside the old ones is a loading row, not the next page. */
function turnedPage(before: ListPage, after: ListPage): boolean {
  if (!before.keys.length) return after.sig !== before.sig;
  if (!after.keys.length) return false;
  const old = new Set(before.keys);
  const now = new Set(after.keys);
  return before.keys.some((key) => !now.has(key)) || after.keys.filter((key) => !old.has(key)).length >= 2;
}

/** Waits for the page after `before`. False when it never came: Next may be slow or broken. */
export async function waitForPageTurn(browser: Actor, extractJs: string, before: ListPage): Promise<boolean> {
  const giveUp = Date.now() + NEXT_PAGE_MS;
  while (Date.now() < giveUp) {
    await sleep(120);
    if (turnedPage(before, await readListPage(browser, extractJs))) return true;
  }
  return false;
}

/**
 * Whether the page itself marks a control as off, on it or its immediate wrapper, though it can still be pressed:
 * `disabled`, `aria-disabled="true"`, `data-disabled="true"`, or a `disabled`/`is-disabled` class token. Class
 * matching is by token, so `disabled:opacity-50` does not count. Controls with the `disabled` attribute or
 * `aria-disabled` never become actions, but a wrapper or class-marked control can still be one.
 */
export async function isMarkedOff(browser: Actor, action: Action): Promise<boolean> {
  if (!Number.isInteger(action.node)) return false;
  const script = `(() => {
  const el = window.__browserLab?.nodes.get(${Number(action.node)});
  const OFF = ':disabled, [disabled], [aria-disabled="true"], [data-disabled="true"], .disabled, .is-disabled';
  return Boolean(el && (el.matches(OFF) || el.parentElement?.matches(OFF)));
})()`;
  return (await browser.evaluate?.(script)) === true;
}

export type RefuseFn = (action: Action) => string | null;

export interface ReadOnlyOutcome {
  outcome?: typeof READ_ONLY;
  detail?: string;
}

// The rows are read from the main page only, so a control inside a frame (an embedded widget) never pages them.
export const ownClick = (a: Action, name: RegExp): boolean =>
  !a.frame && a.kind === "click" && name.test(String(a.label ?? "").trim());

export const scrollAct = (delta: number): Action => ({
  id: "scroll",
  kind: "scroll",
  label: "Scroll",
  delta,
  scan: true,
});
export type ActStepResult = { ok: true } | ({ ok: false; stale?: boolean; gateDetail?: string } & ReadOnlyOutcome);

export const roExtra = (res: ActStepResult): ReadOnlyOutcome =>
  !res.ok && res.outcome === READ_ONLY ? { outcome: READ_ONLY, detail: res.detail } : {};

const roFail = (reason: string): ActStepResult => ({ ok: false, outcome: READ_ONLY, detail: `read-only: ${reason}` });

async function runFreshAct(
  browser: Actor,
  page: Page,
  action: Action,
  text: string | null,
  token?: unknown,
): Promise<ActStepResult> {
  if (!(await browser.fresh(page, action))) return { ok: false, stale: true };
  try {
    await browser.act(action, page, text, token);
    return { ok: true };
  } catch (error) {
    if (error instanceof StalePage) return { ok: false, stale: true };
    throw error;
  }
}

/** Executes an action strictly through observe -> refuse -> fresh -> act (revealing offscreen controls first). */
export async function safeAct(
  browser: Actor,
  observed: Page,
  target: Action,
  text: string | null,
  refuse: RefuseFn | null | undefined,
  gate?: ScanPressGate,
): Promise<ActStepResult> {
  const refusedInitial = refuse?.(target) ?? null;
  if (refusedInitial) return roFail(refusedInitial);
  let page = observed;
  let action = target;
  if (target.offscreen && Number.isInteger(target.node) && target.kind !== "scroll" && target.kind !== "reveal") {
    const reveal: Action = { kind: "reveal", node: target.node, label: target.label };
    const refusedReveal = refuse?.(reveal) ?? null;
    if (refusedReveal) return roFail(refusedReveal);
    const revRes = await runFreshAct(browser, page, reveal, null);
    if (!revRes.ok) return revRes;
    page = await browser.observe();
    const refound = findAct(
      page,
      (a) => a.node === target.node && a.kind === target.kind && (a.value ?? null) === (target.value ?? null),
    );
    if (!refound || becameOther(target, observed, refound, page)) return { ok: false, stale: true };
    const refusedRefound = refuse?.(refound) ?? null;
    if (refusedRefound) return roFail(refusedRefound);
    action = refound;
  }
  if (gate && MUTATING_PRESS_KINDS.has(String(action.kind ?? ""))) {
    const ticket = await gate.before(action, page, text);
    if ("refused" in ticket) return { ok: false, gateDetail: ticket.refused };
    let res: ActStepResult;
    try {
      res = await runFreshAct(browser, page, action, text, ticket.token);
    } catch (error) {
      gate.unknown(ticket.seq);
      throw error;
    }
    if (!res.ok) gate.fail(ticket.seq, ticket.token);
    else gate.after(ticket.seq, Boolean(await browser.sentRequest?.().catch(() => false)));
    return res;
  }
  return await runFreshAct(browser, page, action, text);
}

export async function scrollToTargetY(
  browser: Actor,
  targetY: number,
  refuse?: RefuseFn | null,
  gate?: ScanPressGate,
): Promise<ActStepResult> {
  for (let i = 0; i < 6; i++) {
    const page = await browser.observe();
    const currentY = Number(page.scroll?.y ?? 0);
    const delta = Math.round(targetY - currentY);
    if (Math.abs(delta) <= 24) return { ok: true };
    const res = await safeAct(browser, page, scrollAct(delta), null, refuse, gate);
    if (!res.ok) return res;
    if (Number((await browser.observe()).scroll?.y ?? 0) === currentY) return { ok: true };
  }
  return { ok: true };
}

/** The page's height, list rows and window position, to tell whether anything more arrived. */
export const LIST_SIZE_JS = `(() => {
  const SEP = "__listSize";
  void SEP;
  return { h: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight), rows: document.querySelectorAll('table tr, [role="row"], article, .card, .item, [role="listitem"], main li').length, y: window.scrollY, vh: window.innerHeight };
})()`;

interface ListSize {
  h: number;
  rows: number;
  y: number;
  vh: number;
}

/**
 * The second half of the "no pager parts" evidence: the window is at its bottom and nothing more
 * arrives there. False when it cannot be told. The window is put back where it was.
 */
export async function bottomStaysPut(
  browser: Actor,
  refuse: RefuseFn | null = null,
  gate?: ScanPressGate,
): Promise<boolean> {
  try {
    return await checkBottom(browser, refuse, gate);
  } catch (error) {
    if (error instanceof StalePage) return false; // The page moved: nothing is proven, and what was read stays.
    throw error;
  }
}

async function checkBottom(browser: Actor, refuse: RefuseFn | null, gate?: ScanPressGate): Promise<boolean> {
  const read = async () => (await browser.evaluate?.(LIST_SIZE_JS)) as ListSize | null | undefined;
  const before = await read();
  if (!before) return false;
  const atBottom = before.y + before.vh >= before.h - 4;
  if (!atBottom && !(await scrollToTargetY(browser, before.h - before.vh, refuse, gate)).ok) return false;
  let grew = false;
  for (let i = 0; i < 3 && !grew; i++) {
    await sleep(260);
    const now = await read();
    grew = !now || now.h > before.h + 4 || now.rows > before.rows;
  }
  if (!atBottom) await scrollToTargetY(browser, before.y, refuse, gate);
  return !grew;
}

export async function goAndScroll(
  browser: Actor,
  url: string,
  y: number,
  refuse: RefuseFn | null,
  gate?: ScanPressGate,
): Promise<ActStepResult> {
  const page = await browser.observe();
  if (url && page.url !== url && browser.goto) {
    await browser.goto(url);
    await sleep(80);
  }
  return await scrollToTargetY(browser, y, refuse, gate);
}
