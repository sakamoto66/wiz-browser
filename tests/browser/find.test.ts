/** Find on a long page in a real Chrome, with a stub in Jev's place. */

import { pathToFileURL } from "node:url";
import { afterEach, expect, test } from "vitest";
import { bestRow, FIND_ROWS, type FindRow, findReveal, MIN_ROWS } from "../../src/agent/flow/find.ts";
import { Browser } from "../../src/browser/index.ts";

let browser: Browser | null = null;
afterEach(async () => {
  await browser?.close();
  browser = null;
});

test("lists the controls below the viewport by their surrounding text and scrolls to the one picked", async () => {
  browser = await Browser.open(pathToFileURL("tasks/fixtures/catalog_deep.html").href, {});
  const { rows, height } = (await browser.evaluate(FIND_ROWS)) as { rows: FindRow[]; height: number };
  expect(rows.length).toBeGreaterThan(MIN_ROWS);
  const index = bestRow("Click the Add to cart button of Sage Cushion 420 once; add no other product", rows, height);
  expect(rows[index as number]?.text).toMatch(/^Add Sage Cushion 420 to cart/);
  await browser.evaluate(findReveal(index as number));
  const page = await browser.observe();
  const button = (page.actions ?? []).find(
    (action: { label?: string }) => action.label === "Add Sage Cushion 420 to cart",
  );
  expect(button).toBeDefined();
  expect((button as { offscreen?: boolean }).offscreen).toBeFalsy();
});
