/** Fixed pages for stage 1 of docs/design/list-reading.md: Japanese and numbered-only pagers,
 * the plan_pages shape (no Next on the last page), an inner scroll box, a dead Load more,
 * and a detail page that cannot be opened. Real headless Chrome, no model calls. */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test } from "vitest";
import type { Driver } from "../../src/browser/driver.ts";
import { Browser } from "../../src/browser/index.ts";
import { Recorder } from "../../src/core/metrics.ts";
import type { Plan } from "../../src/core/types.ts";
import { readEntireList, scanEntireList } from "../../src/scans/auto-scan.ts";
import { drilldownScan } from "../../src/scans/drilldown.ts";
import { readPagerFacts } from "../../src/scans/pager-facts.ts";
import { ROOT, tmpPath } from "../helpers.ts";

let browser: Browser | null = null;
let server: Server | null = null;

afterEach(async () => {
  await browser?.close();
  browser = null;
  server?.close();
  server = null;
});

const dataUrl = (html: string) => `data:text/html,${encodeURIComponent(html)}`;

/** Two pages at one address; the pager is a nav.pagination whose next control is 次へ. */
const japanesePager = dataUrl(`<!doctype html><meta charset=utf-8><h1>商品一覧</h1>
<table><tbody id="rows"></tbody></table>
<nav class="pagination" aria-label="ページ送り"><p id="pager"></p></nav>
<script>
let page = 1;
const render = () => {
  document.getElementById("rows").innerHTML = Array.from({ length: 5 }, (_, i) =>
    "<tr><td>商品 p" + page + " r" + i + "</td><td>在庫あり " + i + "</td></tr>").join("");
  document.getElementById("pager").innerHTML =
    (page > 1 ? '<a href="#" id="prev">前へ</a> · ' : "") + page + " ページ中 2" +
    (page < 2 ? ' · <a href="#" id="next">次へ</a>' : "");
  document.getElementById("next")?.addEventListener("click", (e) => { e.preventDefault(); page += 1; render(); });
};
render();
</script>`);

test("a Japanese 次へ pager is followed to the last page and reported complete", async () => {
  browser = await Browser.open(japanesePager);
  const { list, scan } = await readEntireList(browser);
  expect(scan.pagesVisited).toBe(2);
  expect(list).toMatchObject({ complete: true, count: 10, pages: 2, reasons: [] });
}, 60_000);

/** A numbered-only pager (no next word at all), standing on `start` of 3. */
const numberedPager = (start: number) =>
  dataUrl(`<!doctype html><meta charset=utf-8><main><h1>Results</h1>
<table><tbody>${Array.from({ length: 5 }, (_, i) => `<tr><td>Item p${start} r${i}</td><td>in stock ${i}</td></tr>`).join("")}</tbody></table>
<nav class="pagination" aria-label="Pages">${[1, 2, 3]
    .map((n) => `<a href="#"${n === start ? ' aria-current="page"' : ""}>${n}</a>`)
    .join(" ")}</nav></main>`);

test("a numbered-only pager before its last number is not complete", async () => {
  browser = await Browser.open(numberedPager(1));
  const { list, scan } = await readEntireList(browser);
  expect(scan.pagesVisited).toBe(1);
  expect(list).toMatchObject({ complete: false, count: 5, reasons: ["pager_unrecognized"] });
}, 60_000);

test("starting on a later numbered page is not_from_start", async () => {
  browser = await Browser.open(numberedPager(3));
  const { scan } = await readEntireList(browser);
  expect(scan.complete).toBe(false);
  expect(scan.coverage.reasons).toEqual(["not_from_start"]);
}, 60_000);

test("plan_pages (no Next on the final page) still reads whole", async () => {
  browser = await Browser.open(pathToFileURL(join(ROOT, "tasks", "fixtures", "plan_pages.html")).href);
  const { list, scan } = await readEntireList(browser);
  expect(scan).toMatchObject({ complete: true, pagesVisited: 4 });
  expect(list).toMatchObject({ complete: true, count: 40, pages: 4, reasons: [] });
}, 60_000);

test("a list in an inner scroll box is reset to its top and read to its bottom", async () => {
  const page = dataUrl(`<!doctype html><meta charset=utf-8><h1>Boxed</h1>
<div id="box" style="height:180px;overflow-y:auto;width:300px"><table><tbody>
${Array.from({ length: 20 }, (_, i) => `<tr><td>Box item ${i}</td><td>in stock ${i}</td></tr>`).join("")}
</tbody></table></div><script>document.getElementById("box").scrollTop = 240;</script>`);
  browser = await Browser.open(page);
  const scan = await scanEntireList(browser, 5, null, { requireMetric: false });
  expect(scan.rows).toHaveLength(20);
  expect(scan.coverage).toMatchObject({ complete: true, reasons: [] });
}, 60_000);

test("a Load more that adds nothing is pressed once and reported next_unresponsive", async () => {
  const page = dataUrl(`<!doctype html><meta charset=utf-8><h1>Dead button</h1>
<table><tbody>${Array.from({ length: 5 }, (_, i) => `<tr><td>Item ${i}</td><td>in stock ${i}</td></tr>`).join("")}</tbody></table>
<button id="more">Load more</button>
<script>document.getElementById("more").addEventListener("click", () => {
  document.body.dataset.presses = String(Number(document.body.dataset.presses || 0) + 1);
});</script>`);
  browser = await Browser.open(page);
  const scan = await scanEntireList(browser, 5, null, { requireMetric: false, loadMoreWaitMs: 400 });
  expect(scan.complete).toBe(false);
  expect(scan.coverage.reasons).toEqual(["next_unresponsive"]);
  expect(await browser.evaluate("document.body.dataset.presses")).toBe("1");
}, 60_000);

test("a failed goto waits for the error page, and the next goto still works", async () => {
  browser = await Browser.open(japanesePager);
  await expect(browser.goto("http://127.0.0.1:1/nowhere")).rejects.toThrow();
  await browser.goto(japanesePager);
  expect(await browser.evaluate("document.querySelectorAll('#rows tr').length")).toBe(5);
}, 60_000);

test("drilldown keeps the readable details when one detail page cannot be opened", async () => {
  const listPage = `<!doctype html><meta charset=utf-8><h1>Items</h1><table><tbody>
    <tr><td>One</td><td><a href="/d1">View</a></td></tr>
    <tr><td>Bad</td><td><a href="/bad">View</a></td></tr>
    <tr><td>Two</td><td><a href="/d3">View</a></td></tr>
  </tbody></table>`;
  const detail = (n: string) => `<!doctype html><meta charset=utf-8><h1>Detail ${n}</h1><p>Price $${n}</p>`;
  server = createServer((req, res) => {
    const url = req.url ?? "/";
    if (url.startsWith("/bad")) {
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    if (url.startsWith("/d1")) return res.end(detail("1"));
    if (url.startsWith("/d3")) return res.end(detail("3"));
    return res.end(listPage);
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await Browser.open(`${base}/list`);
  const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
  try {
    const res = await drilldownScan(
      browser as unknown as Driver,
      null,
      { goal: "read all details", values: [], steps: [] } as Plan,
      { linkText: "View", maxItems: 10 },
      recorder,
    );
    expect(res.items.map((i) => i.url)).toEqual([`${base}/d1`, `${base}/d3`]);
    expect(res.failed_details?.map((f) => f.url)).toEqual([`${base}/bad`]);
    expect(res.coverage).toMatchObject({ complete: false, reasons: ["detail_failed"] });
    expect(res.coverage.failed_details).toEqual(res.failed_details);
  } finally {
    recorder.close();
  }
}, 60_000);

/** Pages of five rows with a pager `pager(page)`; #next turns the page. */
const paged = (pages: number, pager: string, extra = "") =>
  dataUrl(`<!doctype html><meta charset=utf-8><main><h1>Results</h1>${extra}
<table><tbody id="rows"></tbody></table><div id="wrap"></div></main><script>
let page = 1;
const render = () => {
  document.getElementById("rows").innerHTML = Array.from({ length: 5 }, (_, i) =>
    "<tr><td>Item p" + page + " r" + i + "</td><td>in stock " + i + "</td></tr>").join("");
  document.getElementById("wrap").innerHTML = (${pager})(page, ${pages});
  document.getElementById("next")?.addEventListener("click", (e) => { e.preventDefault(); page += 1; render(); });
};
render();
</script>`);

for (const [name, pager, extra] of [
  ["Next → outside a pager", `(p, n) => p < n ? '<a href="#" id="next">Next →</a>' : ""`, ""],
  [
    "Next → in a pagination nav",
    `(p, n) => '<nav class="pagination">' + (p < n ? '<a href="#" id="next">Next →</a>' : "") + "</nav>"`,
    "",
  ],
  [
    "a number window ending at the current page",
    `(p) => '<nav class="pagination">' + Array.from({ length: p }, (_, i) => '<a href="#"' + (i + 1 === p ? ' aria-current="page"' : "") + ">" + (i + 1) + "</a>").join("") + (p < 4 ? '<a href="#" id="next">Next</a>' : "") + "</nav>"`,
    "",
  ],
  [
    "a page-size text that looks like a total",
    `(p, n) => p < n ? '<a href="#" id="next">Next</a>' : ""`,
    "<p>Show 5 items per page</p>",
  ],
] as const) {
  test(`a live next control is followed: ${name}`, async () => {
    browser = await Browser.open(paged(4, pager, extra));
    const { list } = await readEntireList(browser);
    expect(list).toMatchObject({ complete: true, count: 20, pages: 4, reasons: [] });
  }, 60_000);
}

test("a hidden template row and smooth scrolling do not break an inner scroll box", async () => {
  const page = dataUrl(`<!doctype html><meta charset=utf-8><h1>Boxed</h1>
<table style="display:none"><tbody><tr><td>template</td></tr></tbody></table>
<div id="box" style="height:180px;overflow-y:auto;width:300px;scroll-behavior:smooth"><table><tbody>
${Array.from({ length: 20 }, (_, i) => `<tr><td>Box item ${i}</td><td>in stock ${i}</td></tr>`).join("")}
</tbody></table></div><script>document.getElementById("box").scrollTo({ top: 240, behavior: "instant" });</script>`);
  browser = await Browser.open(page);
  const scan = await scanEntireList(browser, 5, null, { requireMetric: false });
  expect(scan.coverage).toMatchObject({ complete: true, reasons: [] });
}, 60_000);

test("a Japanese 件の結果 total is read", async () => {
  browser = await Browser.open(
    dataUrl(`<!doctype html><meta charset=utf-8><main><p>123件の結果</p>
<table><tbody><tr><td>one</td></tr></tbody></table></main>`),
  );
  expect((await readPagerFacts(browser))?.statedTotal).toBe(123);
}, 60_000);
