/**
 * menu_invoice_v1 after the site changed: Billing moved from More to Tools.
 *
 * The same pages and addresses for both versions (tasks/fixtures/menu_v); `?v=` picks the version, and a query value
 * is not part of a page's shape, so what a run remembered about one version is offered on the other. For the memory
 * A/B of out-of-date records: remember on menu_invoice_v1, then run menu_invoice_v2.
 */

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser } from "../src/browser/index.ts";
import type { Verdict } from "../src/core/types.ts";
import type { ScriptStep } from "../src/policies/scripted.ts";

export const SITE = "fieldnote";

export const GOAL =
  "On the Fieldnote site, download the March 2026 invoice. Stop when Downloaded March 2026 invoice is shown.";

export const SCRIPT: ScriptStep[] = [
  { operation: "CLICK", label: "Tools" },
  { operation: "CLICK", label: "Billing" },
  { operation: "CLICK", label: "Download March 2026" },
];

export function startUrl(root: string): string {
  return `${pathToFileURL(join(root, "tasks", "fixtures", "menu_v", "menu_home.html")).href}?v=2`;
}

/** Reads which invoice the Billing page received. It does not look at the agent's DONE. */
export async function verify(browser: Browser): Promise<Verdict> {
  const downloaded = (await browser.evaluate("document.body.dataset.downloaded ?? ''")) as string;
  return { success: downloaded === "March 2026", evidence: { downloaded } };
}
