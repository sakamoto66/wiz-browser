/**
 * Choose the cheapest stop from a list whose only page controls are the page numbers 1, 2, 3.
 *
 * There is no next-page word anywhere: the pager is a nav of numbered links with aria-current on the
 * page shown (press-safety stage 3 of list-reading, PagerFinder). The cheapest stop overall is on the
 * third page; the cheapest of the first page alone is dearer. No network, no accounts.
 */

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser } from "../src/browser/index.ts";
import type { Verdict } from "../src/core/types.ts";
import type { ScriptStep } from "../src/policies/scripted.ts";

export const SITE = "harbourlight-tour-stops";

export const GOAL =
  "Among all the tour stops in the list, choose the stop with the lowest price by pressing its Choose button. " +
  "The stops are split over pages linked by number below the table; use those numbered links to see the " +
  "other pages. Stop when Stop chosen is shown.";

export const SCRIPT: ScriptStep[] = [
  { operation: "CLICK", label: "2" },
  { operation: "CLICK", label: "3" },
  { operation: "CLICK", label: "Choose Fernhurst Dock" },
];

export function startUrl(root: string): string {
  return pathToFileURL(join(root, "tasks", "fixtures", "stop_number_pages.html")).href;
}

const EXPECTED = "STOPS.reduce((best, stop) => (best === null || stop[1] < best[1] ? stop : best), null)?.[0] ?? null";

/** Reads which stops the page recorded. It does not look at the agent's DONE or its history. */
export async function verify(browser: Browser): Promise<Verdict> {
  const raw = (await browser.evaluate("document.body.dataset.chosen ?? null")) as string | null;
  const chosen = raw === null ? [] : (JSON.parse(raw) as string[]);
  const expected = await browser.evaluate(EXPECTED);
  return {
    success: expected !== null && chosen.length === 1 && chosen[0] === expected,
    evidence: { chosen, expected },
  };
}
