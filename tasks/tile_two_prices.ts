/**
 * Choose by the current price from rows that show two amounts: a saving, then the current price.
 *
 * The first amount in most rows is what is saved, not what the set costs, so reading the first amount
 * picks the Quarry Ribbon tiles (press-safety stage 2 of list-reading, price reading). The lowest
 * current price is the Clinker Basket tiles. No network, no accounts.
 */

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser } from "../src/browser/index.ts";
import type { Verdict } from "../src/core/types.ts";
import type { ScriptStep } from "../src/policies/scripted.ts";

export const SITE = "kilnhouse-tile-sets";

export const GOAL =
  "Among all the tile sets in the table, choose the set with the lowest current price by pressing its " +
  "Choose button. Where a saving is shown before the current price, the saving is not the price. " +
  "Stop when Set chosen is shown.";

export const SCRIPT: ScriptStep[] = [{ operation: "CLICK", label: "Choose Clinker Basket tiles" }];

export function startUrl(root: string): string {
  return pathToFileURL(join(root, "tasks", "fixtures", "tile_two_prices.html")).href;
}

const EXPECTED =
  "TILES.reduce((best, tile) => (best === null || tile.current < best.current ? tile : best), null)?.name ?? null";

/** Reads which sets the page recorded. It does not look at the agent's DONE or its history. */
export async function verify(browser: Browser): Promise<Verdict> {
  const raw = (await browser.evaluate("document.body.dataset.chosen ?? null")) as string | null;
  const chosen = raw === null ? [] : (JSON.parse(raw) as string[]);
  const expected = await browser.evaluate(EXPECTED);
  return {
    success: expected !== null && chosen.length === 1 && chosen[0] === expected,
    evidence: { chosen, expected },
  };
}
