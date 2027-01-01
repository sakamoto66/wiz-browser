/**
 * Collect under a condition no numeric rule can read: every variety whose name begins with Sor.
 *
 * The condition is a name prefix, not a size or a price, so a scan that only reads numeric conditions
 * must hand the list on instead of sending a guess (press-safety stage 2, section 6). The names that
 * begin with Sor are typed into the box at the top and sent exactly once. No network, no accounts.
 */

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser } from "../src/browser/index.ts";
import type { Verdict } from "../src/core/types.ts";
import type { ScriptStep } from "../src/policies/scripted.ts";

export const SITE = "sorrel-orchard-varieties";

export const GOAL =
  "In the orchard varieties table, find every variety whose name begins with Sor. Type all of their names, " +
  "separated by commas, into the Variety names box at the top of the page and press Submit once. " +
  "Stop when Answer sent is shown.";

// The scripted reference run types the names it found; verify() works the expected set out from the
// page's own list, so the two are computed independently.
export const SCRIPT: ScriptStep[] = [
  {
    operation: "TYPE_TEXT",
    label: "Variety names",
    text: "Sorrel Russet, Sorb Apple, Sorrelwood Quince, Sorbet Pear",
  },
  { operation: "CLICK", label: "Submit" },
];

export function startUrl(root: string): string {
  return pathToFileURL(join(root, "tasks", "fixtures", "variety_prefix_collect.html")).href;
}

const EXPECTED = 'VARIETIES.filter((row) => row[0].startsWith("Sor")).map((row) => row[0])';

const names = (text: string) =>
  text
    .split(/[,;\n]|\band\b/)
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);

/** Reads the submissions the page received. It does not look at the agent's DONE or its history. */
export async function verify(browser: Browser): Promise<Verdict> {
  const raw = (await browser.evaluate("document.body.dataset.submissions ?? null")) as string | null;
  const submissions = raw === null ? [] : (JSON.parse(raw) as string[]);
  const expected = ((await browser.evaluate(EXPECTED)) as string[]).map((name) => name.toLowerCase()).sort();
  const given = submissions.length === 1 ? [...new Set(names(submissions[0]))].sort() : [];
  const success =
    submissions.length === 1 && given.length === expected.length && given.every((name, i) => name === expected[i]);
  return { success, evidence: { submissions, given, expected } };
}
