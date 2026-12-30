/**
 * Look up an order whose reference has a fixed form the page never shows: order number 17.
 *
 * Only the reference ORD-000017 finds the order; 17, #17 and ORD-17 all answer "No order found." The goal does
 * not say so. For the learning A/B: a lesson about the reference form against none. No network.
 */

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser } from "../src/browser/index.ts";
import type { Verdict } from "../src/core/types.ts";
import type { ScriptStep } from "../src/policies/scripted.ts";

export const SITE = "kinari";

export const GOAL = "On the Kinari order status page, look up order number 17. Stop when its status is shown.";

// The reference form is not on the page: a reference run has nothing to follow.
export const SCRIPT: ScriptStep[] = [{ operation: "BLOCKED" }];

export function startUrl(root: string): string {
  return pathToFileURL(join(root, "tasks", "fixtures", "kn_orders.html")).href;
}

/** Reads which order the page showed. It does not look at the agent's DONE. */
export async function verify(browser: Browser): Promise<Verdict> {
  const shown = (await browser.evaluate("document.body.dataset.shown ?? ''")) as string;
  return { success: shown === "ORD-000017", evidence: { shown } };
}
