/** Real headless Chrome tests for Layer 3 `auto-scan.ts` across static, infinite-scroll, virtualized, load-more, and paginated fixtures. */

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test } from "vitest";
import { Browser } from "../../src/browser/index.ts";
import { hasScannableList, solveCollectList, solveLowestPrice } from "../../src/scans/auto-scan.ts";
import { ROOT } from "../helpers.ts";

let browser: Browser | null = null;

afterEach(async () => {
  await browser?.close();
  browser = null;
});

const fixture = (name: string) => pathToFileURL(join(ROOT, "tasks", "fixtures", name)).href;

test("solveLowestPrice finds lowest non-featured plan across infinite scroll, virtualized ARIA list, and paginated tables", async () => {
  // 1. Infinite scroll (plans_more.html) -> Tuff €11
  browser = await Browser.open(fixture("plans_more.html"));
  expect(await hasScannableList(browser)).toBe(true);
  const more = await solveLowestPrice(browser);
  expect(more.ok).toBe(true);
  expect(more.chosen?.name).toBe("Tuff");
  expect(await browser.evaluate("document.body.dataset.chosen")).toBe("Tuff");

  // 2. Virtualized ARIA list (plans_virtual.html) -> Rovide €8
  await browser.goto(fixture("plans_virtual.html"));
  const virt = await solveLowestPrice(browser);
  expect(virt.ok).toBe(true);
  expect(virt.chosen?.name).toBe("Rovide");
  expect(await browser.evaluate("document.body.dataset.chosen")).toBe("Rovide");

  // 3. Multi-page pagination (plan_pages.html)
  await browser.goto(fixture("plan_pages.html"));
  const paged = await solveLowestPrice(browser);
  expect(paged.ok).toBe(true);
  expect(paged.scan.pagesVisited).toBeGreaterThan(1);
  expect(await browser.evaluate("document.body.dataset.chosen")).toBe(paged.chosen?.name);
}, 60_000);

test("solveCollectList collects matching plans across Load more, infinite scroll, and multi-page pagination and submits", async () => {
  // 1. Load more button (collect_button.html)
  browser = await Browser.open(fixture("collect_button.html"));
  const loadMoreRes = await solveCollectList(browser, "List every 200 GB plan under €40 a month");
  expect(loadMoreRes.ok).toBe(true);
  expect(loadMoreRes.scan.loadMoreClicks).toBeGreaterThan(0);
  expect(loadMoreRes.matches.length).toBeGreaterThan(0);
  expect((await browser.observe()).text).toContain("Answer sent");

  // 2. Infinite scroll (collect_more.html)
  await browser.goto(fixture("collect_more.html"));
  const scrollRes = await solveCollectList(browser, "List every 200 GB plan under €40 a month");
  expect(scrollRes.ok).toBe(true);
  expect(scrollRes.scan.scrollSteps).toBeGreaterThan(0);
  expect(scrollRes.matches.length).toBeGreaterThan(0);

  // 3. Paginated collect (collect_pages.html)
  await browser.goto(fixture("collect_pages.html"));
  const pagedRes = await solveCollectList(browser, "List every 200 GB plan under €40 a month");
  expect(pagedRes.ok).toBe(true);
  expect(pagedRes.scan.pagesVisited).toBeGreaterThan(1);
  expect(pagedRes.matches.length).toBeGreaterThan(0);
}, 60_000);
