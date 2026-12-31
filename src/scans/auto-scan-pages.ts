/** Tells which page of a paginated list is showing, and whether a press of Next turned it. */

import type { Actor } from "../agent/outcomes.ts";
import { sleep } from "../core/format.ts";
import type { Action, Page } from "../core/types.ts";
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
 * Whether the page itself marks a control as off, on it or its wrapper, though it can still be pressed. Controls with
 * the `disabled` attribute or `aria-disabled` never become actions.
 */
export async function isMarkedOff(browser: Actor, action: Action): Promise<boolean> {
  if (!Number.isInteger(action.node)) return false;
  const script = `(() => {
  const el = window.__browserLab?.nodes.get(${Number(action.node)});
  const OFF = '.disabled, .is-disabled, [aria-disabled="true"], [data-disabled="true"]';
  return Boolean(el && (el.matches(OFF) || el.parentElement?.matches(OFF)));
})()`;
  return Boolean(await browser.evaluate?.(script));
}
