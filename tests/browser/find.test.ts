/** `findOnLongPage` on a real long page: words first, Jev (a stub here) when the words name no place. */

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test } from "vitest";
import { Attempt } from "../../src/agent/attempt.ts";
import { findOnLongPage } from "../../src/agent/find.ts";
import { Browser } from "../../src/browser/index.ts";
import { Recorder } from "../../src/core/metrics.ts";
import type { Policy } from "../../src/core/types.ts";
import { ROOT, tmpPath } from "../helpers.ts";

let browser: Browser | null = null;

afterEach(async () => {
  await browser?.close();
  browser = null;
});

const TARGET = "Add Sage Cushion 420 to cart";

async function search(goal: string, chance: (row: string) => number) {
  browser = await Browser.open(pathToFileURL(join(ROOT, "tasks", "fixtures", "catalog_deep.html")).href);
  const asked: string[] = [];
  const policy = {
    name: "stub",
    calls: [],
    scoreNoul: async (_state: unknown, items: { key: string; instructions: unknown }[]) => {
      asked.push(...items.map((item) => String(item.instructions)));
      return new Map(items.map((item) => [item.key, chance(String(item.instructions))]));
    },
  } as unknown as Policy;
  const run = new Attempt({
    browser,
    policy,
    plan: { goal, values: [] },
    recorder: new Recorder(join(tmpPath(), "find.jsonl")),
    history: [],
    page: await browser.observe(),
    decisions: 0,
    onChange: () => {},
    started: 0,
  });
  const searched = new Set<string>();
  const moved = await findOnLongPage(run, searched);
  const again = await findOnLongPage(run, searched);
  const inView = await browser.evaluate(
    `(() => { const r = document.querySelector('[aria-label="${TARGET}"]').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()`,
  );
  return { moved, again, inView, asked };
}

test("words that name one row scroll to it without asking Jev, once for an address and goal", async () => {
  const result = await search("Add one Sage Cushion 420 to the cart.", () => 0);
  expect(result).toMatchObject({ moved: true, again: false, inView: true, asked: [] });
}, 60_000);

test("a goal sharing no word asks Jev about every row, and an unsure answer moves nothing", async () => {
  const found = await search("若草色の座布団の四百二十番", (row) => (row.includes("Cushion 420") ? 0.9 : 0.1));
  expect(found).toMatchObject({ moved: true, inView: true });
  expect(found.asked.length).toBeGreaterThan(900);
  await browser?.close();
  const unsure = await search("若草色の座布団の四百二十番", () => 0.2);
  expect(unsure).toMatchObject({ moved: false, inView: false });
}, 60_000);
