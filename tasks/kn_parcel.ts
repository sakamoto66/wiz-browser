/**
 * Enter a value in a unit the page never names: the parcel weighs 2.5 kg.
 *
 * The Weight field takes grams, and nothing on the page says so, so 2.5 is saved as 2.5 g. The goal does not say
 * so. For the learning A/B: a lesson about the unit against none. No network.
 */

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser } from "../src/browser/index.ts";
import type { Verdict } from "../src/core/types.ts";
import type { ScriptStep } from "../src/policies/scripted.ts";

export const SITE = "kinari";

export const GOAL =
  "On the Kinari parcel page, set the parcel weight to 2.5 kg and press Save. Stop when Saved is shown.";

export const SCRIPT: ScriptStep[] = [{ operation: "BLOCKED" }];

export function startUrl(root: string): string {
  return pathToFileURL(join(root, "tasks", "fixtures", "kn_parcel.html")).href;
}

/** Reads the weight the page saved. It does not look at the agent's DONE. */
export async function verify(browser: Browser): Promise<Verdict> {
  const weight = (await browser.evaluate("document.body.dataset.weight ?? ''")) as string;
  return { success: weight === "2500", evidence: { weight } };
}
