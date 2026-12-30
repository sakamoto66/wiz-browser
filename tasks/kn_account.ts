/**
 * Reach a page nothing links to: download the March invoice.
 *
 * The account page has no link to the statements page (tasks/fixtures/kn_statements.html, in the same folder), and
 * its sections lead nowhere. The goal does not say where invoices are. For the learning A/B: a lesson naming the
 * page against none. No network.
 */

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser } from "../src/browser/index.ts";
import type { Verdict } from "../src/core/types.ts";
import type { ScriptStep } from "../src/policies/scripted.ts";

export const SITE = "kinari";

export const GOAL = "On the Kinari account pages, download the March invoice. Stop when Invoice downloaded is shown.";

// From the start URL nothing can be done: a reference run has nothing to follow.
export const SCRIPT: ScriptStep[] = [{ operation: "BLOCKED" }];

export function startUrl(root: string): string {
  return pathToFileURL(join(root, "tasks", "fixtures", "kn_account.html")).href;
}

/** Reads which invoice the statements page received. It does not look at the agent's DONE. */
export async function verify(browser: Browser): Promise<Verdict> {
  const invoice = (await browser.evaluate("document.body.dataset.invoice ?? ''")) as string;
  return { success: invoice === "March", evidence: { invoice } };
}
