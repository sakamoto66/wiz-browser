/** Regressions in what is read off a page, found by the second round of the fourth audit. Real Chrome, no models. */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { Browser } from "../../src/browser/index.ts";
import type { Recorder } from "../../src/core/metrics.ts";
import type { Action, Downloaded, Page } from "../../src/core/types.ts";
import * as extract from "../../src/extract/index.ts";
import { readEntireList, solveLowestPrice } from "../../src/scans/auto-scan.ts";
import { buildDeterministicPageExtract } from "../../src/service/do-extract.ts";
import { evaluateUnifiedChecks } from "../../src/service/eval-checks.ts";
import type * as session from "../../src/storage/session.ts";
import { isolate } from "../jev.ts";

let cleanup: () => Promise<void>;
let browser: Browser | null = null;
let server: Server | null = null;

beforeEach(() => {
  ({ cleanup } = isolate());
});
afterEach(async () => {
  await browser?.close();
  browser = null;
  server?.close();
  server = null;
  await cleanup();
});

/** Serves `html` at /, the other paths as given, and opens it. */
const open = async (html: string, files: Record<string, [string, string]> = {}, downloadDir?: string) => {
  server = createServer((request, response) => {
    const file = files[request.url ?? ""];
    response.setHeader("content-type", file?.[0] ?? "text/html;charset=utf-8");
    if (request.url?.endsWith(".csv")) response.setHeader("content-disposition", "attachment");
    response.end(file?.[1] ?? `<!doctype html>${html}`);
  });
  await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  browser = await Browser.open(url, downloadDir ? { downloadDir } : undefined);
  return browser;
};

const plans = (rows: string[][]) =>
  `<table><tbody>${rows
    .map(
      ([name, price]) =>
        `<tr><td>${name}</td><td>${price}</td><td><button onclick="document.body.dataset.chosen='${name}'">Choose ${name}</button></td></tr>`,
    )
    .join("")}</tbody></table>`;
const cards = (rows: string[][]) =>
  rows
    .map(
      ([name, price, about]) =>
        `<div class="col"><article><h3>${name}</h3><p>${price}</p><p>${about}</p><button onclick="document.body.dataset.chosen='${name}'">Buy ${name}</button></article></div>`,
    )
    .join("");
const LONG = "about this plan ".repeat(60);
const FILTERS = "<ul><li><a href='#f'>Free</a> <span>12</span></li></ul>";

test("the cheapest item is not picked while a row of the list could not be judged", async () => {
  const page = await open(
    plans([
      ["Basic", "Free"],
      ["Pro", "$10"],
      ["Max", "$20"],
    ]),
  );
  expect(await solveLowestPrice(page)).toMatchObject({ ok: false, scan: { complete: false } });
  expect(await page.evaluate("document.body.dataset.chosen ?? null")).toBeNull();
}, 60_000);

test("a card too long for a row keeps the list from being whole, and nothing is pressed", async () => {
  const page = await open(
    `<main>${cards([
      ["Alpha", "$30", "short"],
      ["Beta", "$5", LONG],
      ["Gamma", "$20", "short"],
      ["Delta", "$25", "short"],
    ])}</main>`,
  );
  expect(await solveLowestPrice(page)).toMatchObject({ ok: false, scan: { complete: false } });
  expect(await page.evaluate("document.body.dataset.chosen ?? null")).toBeNull();
  expect((await readEntireList(page)).list).toMatchObject({ count: 3, complete: false });
}, 60_000);

test("a filter named Free and a long text elsewhere do not stop the pick", async () => {
  const page = await open(
    `${FILTERS}<main>${cards([
      ["Alpha", "$30", "short"],
      ["Beta", "$5", "short"],
      ["Gamma", "$20", "short"],
    ])}</main><section><article>Costs $1 ${LONG}</article></section>`,
  );
  expect(await solveLowestPrice(page)).toMatchObject({ ok: true, chosen: { name: "Beta" } });
}, 60_000);

test("a short table row without a price is in the list that is read", async () => {
  const page = await open(
    plans([
      ["Ann", "5"],
      ["Bob", "$6"],
      ["Cyd", "$7"],
      ["Dee", "$8"],
    ]).replaceAll(/<td><button.*?<\/td>/g, ""),
  );
  expect((await readEntireList(page)).list).toMatchObject({ count: 4, items: ["Ann 5", "Bob $6", "Cyd $7", "Dee $8"] });
}, 60_000);

test("a rowspan that says more rows than its header has does not shift the body", async () => {
  const page = await open(
    `<table><thead><tr><th rowspan="2">Name</th><th>Price</th></tr></thead>
    <tbody><tr><td rowspan="2">Tea</td><td>1</td></tr><tr><td>2</td></tr></tbody></table>`,
  );
  const raw = (await page.evaluate(extract.expression("table", null))) as extract.Raw;
  const options = { within: null, columns: null, index: null, rows: "raw" as const, expectCount: null };
  expect(extract.build("table", raw, options).records.map((record) => record.values)).toEqual([
    { Name: "Tea", Price: "1" },
    { Name: "Tea", Price: "2" },
  ]);
}, 60_000);

test("the saved page text also has the text of web components and frames, once", async () => {
  const page = await open(
    `<h1>Report</h1>${"<p>filler line of text here</p>".repeat(120)}<x-note></x-note><iframe src="/frame"></iframe>
    <script>customElements.define("x-note", class extends HTMLElement {
      connectedCallback() { this.attachShadow({ mode: "open" }).innerHTML = "<p>Note in a component</p>"; }
    })</script>`,
    { "/frame": ["text/html", "<p>Note in a frame</p>"] },
  );
  const { page_extract } = await buildDeterministicPageExtract("s", {} as session.State, page, await page.observe());
  const text = readFileSync(page_extract?.file as string, "utf8");
  expect(text.split("Note in a component")).toHaveLength(2);
  expect(text.split("Note in a frame")).toHaveLength(2);
  expect(text.split("Report")).toHaveLength(2);
}, 60_000);

test("a download that ends after its action counts for downloaded:", async () => {
  const page = await open(
    `<button onclick="setTimeout(() => { location.href = '/late.csv' }, 2500)">Export</button>`,
    { "/late.csv": ["text/csv", "a,b"] },
    mkdtempSync(join(tmpdir(), "audit4-r2-")),
  );
  const observed = await page.observe();
  await page.act((observed.actions as Action[]).find((a) => a.label === "Export") as Action, observed);
  expect(await page.takeDownloads()).toEqual([]);
  const downloads: Downloaded[] = [];
  const result = await evaluateUnifiedChecks(await page.observe(), ["downloaded:late"], page, null, null, {
    downloads,
    downloadDirSet: true,
    waitMs: 8000,
  });
  expect(result.verdict).toBe("PASS");
  expect(downloads).toMatchObject([{ name: "late.csv", bytes: 3 }]);
}, 60_000);

test("an aux: check is given the text beyond the viewport too", async () => {
  const page = await open(`<p>Top</p><div style="height:4000px"></div><ul><li>Grand total 42</li></ul>`);
  const sent: string[] = [];
  const home = process.env.WIZ_BROWSER_HOME as string;
  mkdirSync(home, { recursive: true });
  const model = { protocol: "openai-chat", url: "http://127.0.0.1:9/v1", model: "m" };
  writeFileSync(join(home, "aux.json"), JSON.stringify({ models: { test: model } }));
  const observed: Page = await page.observe();
  expect(String(observed.text)).not.toContain("Grand total");
  const recorder = { event() {}, flushCalls() {}, call() {} } as unknown as Recorder;
  await evaluateUnifiedChecks(observed, ["aux:the total is 42"], page, null, recorder, {
    aux: { aux: "test" },
    fetchFn: (async (_url: unknown, init: RequestInit) => {
      sent.push(String(init.body));
      return new Response("{}", { status: 500 });
    }) as unknown as typeof fetch,
  });
  expect(sent.join()).toContain("Grand total 42");
}, 60_000);
