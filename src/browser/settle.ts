/** Waits for pending network requests and DOM mutations to settle before observing a page. */

import type { Page as PlaywrightPage } from "playwright-core";
import { sleep } from "../core/format.ts";
import { StalePage } from "../core/types.ts";
import type { PendingTracker } from "./pending.ts";
import { SETTLE_ACTIVE_CAP_MS, SETTLE_CAP_MS, settleScript } from "./scripts/index.ts";

const OBSERVE_BACKOFF_MS = [50, 100, 150, 200, 250, 300, 400, 500, 500, 500];

/** Extracts a concise diagnostic string from CDP Runtime.ExceptionDetails for run logs. */
export function formatExceptionDetails(details: unknown): string {
  if (!details || typeof details !== "object") return "js_exception";
  const d = details as { text?: unknown; exception?: { description?: unknown; value?: unknown } };
  const raw = d.exception?.description ?? d.exception?.value ?? d.text ?? "js_exception";
  const firstLine = String(raw).split("\n")[0]?.trim() || "js_exception";
  return `js_exception:${firstLine.slice(0, 160)}`;
}

/** Retries page observation with progressive backoff and surfaces the last StalePage detail on exhaustion. */
export async function observeWithRetry<T>(attempt: () => Promise<T | null>): Promise<T> {
  let lastChanged: string[] = [];
  for (const delayMs of OBSERVE_BACKOFF_MS) {
    let state: T | null = null;
    try {
      state = await attempt();
    } catch (error) {
      if (!(error instanceof StalePage)) throw error;
      if (error.changed.length) lastChanged = error.changed;
    }
    if (state !== null) return state;
    await sleep(delayMs);
  }
  const suffix = lastChanged.length ? `: ${lastChanged[0]}` : "";
  throw new StalePage(`Page did not settle${suffix}`, lastChanged);
}

export async function settlePage(
  page: PlaywrightPage,
  pending: PendingTracker,
  evaluate: (expression: string, options?: { awaitPromise?: boolean }) => Promise<unknown>,
): Promise<void> {
  const start = performance.now();
  const activeDeadline = start + SETTLE_ACTIVE_CAP_MS;
  while (true) {
    if (pending.count(page) > 0) {
      const idle = await pending.waitUntilIdle(page, activeDeadline);
      if (!idle) {
        pending.ignoreCurrent(page);
        return;
      }
    }
    const remainingActive = Math.max(0, activeDeadline - performance.now());
    const remainingCap = Math.min(SETTLE_CAP_MS, remainingActive);
    await evaluate(settleScript({ capMs: remainingCap, activeCapMs: remainingActive }), { awaitPromise: true });
    if (pending.count(page) === 0) return;
    if (performance.now() >= activeDeadline) {
      pending.ignoreCurrent(page);
      return;
    }
  }
}

/** Navigates to a URL, waiting for load. On failure, waits until the error page's navigation has
 * committed (its address stops changing) and it has loaded, so the next move does not race it. */
export async function gotoAndSettle(page: PlaywrightPage, url: string): Promise<void> {
  try {
    await page.goto(url, { waitUntil: "load" });
  } catch (error) {
    try {
      const settleBy = Date.now() + 3000;
      let last = page.url();
      let stable = 0;
      while (Date.now() < settleBy && stable < 3) {
        await page.waitForTimeout(100);
        const now = page.url();
        if (now === last) stable += 1;
        else {
          stable = 0;
          last = now;
        }
      }
    } catch {
      // The page is gone; there is nothing left to wait for.
    }
    await page.waitForLoadState("load", { timeout: 2000 }).catch(() => {});
    throw error;
  }
}
