/** Regressions found by the fourth audit, round 3: patterns that are common on real pages. */

import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { intoView } from "../../src/agent/execute.ts";
import { Browser } from "../../src/browser/index.ts";
import { Recorder } from "../../src/core/metrics.ts";
import type { Action, Page } from "../../src/core/types.ts";
import * as extract from "../../src/extract/index.ts";
import { readEntireList, solveLowestPrice } from "../../src/scans/auto-scan.ts";
import { tmpPath } from "../helpers.ts";
import { find, fixture } from "./support.ts";

let browser: Browser;

afterEach(async () => {
  await browser.close();
});

async function open(body: string): Promise<Page> {
  browser = await Browser.open(fixture("page.html", `<!doctype html><meta charset=utf-8><title>Page</title>${body}`));
  return browser.observe();
}
const labelled = (page: Page, label: string, kind = "click") =>
  find(page, (a) => a.kind === kind && a.label.includes(label));
/** Notes the innermost element with data-n that each click reaches. */
const LOG = `<script>window.got = []; addEventListener("click", e => {
  got.push(e.target.closest("[data-n]")?.dataset.n); e.preventDefault(); }, true)</script>`;

test("a card link is pressed beside the button it holds, and a link that is all button through it", async () => {
  const page = await open(`${LOG}
    <a href="#shoes" data-n="card" style="display:block;position:relative;width:300px;height:200px">Blue shoes
      <button data-n="cart" style="position:absolute;left:120px;top:80px;width:60px;height:40px">Add to cart</button></a>
    <a href="#go" data-n="link"><button data-n="go">Go on</button></a>
    <a href="#full" data-n="full" style="display:block;position:relative;width:100px;height:40px"><img alt="Red hat">
      <button data-n="view" style="position:absolute;inset:0;width:100%">Quick view</button></a>`);
  await browser.act(
    find(page, (a) => a.role === "link" && a.label.startsWith("Blue shoes")),
    page,
  );
  await browser.act(
    find(page, (a) => a.role === "link" && a.label === "Go on"),
    page,
  );
  await browser.act(
    find(page, (a) => a.role === "link" && a.label.startsWith("Red hat")),
    page,
  );
  expect(await browser.evaluate("got")).toEqual(["card", "go", "view"]);
});

test("a dropdown whose options were replaced does not take another option of the same value", async () => {
  const page = await open(`<label>City <select id="city"><option value="0">-<option value="1">Paris</select></label>`);
  await browser.evaluate(`city.innerHTML = '<option value="0">-<option value="1">Berlin'`);
  await expect(browser.act(labelled(page, "Paris", "select"), page)).rejects.toMatchObject({ name: "StalePage" });
  expect(await browser.evaluate("city.value")).toBe("0");
  const next = await browser.observe();
  await browser.act(labelled(next, "Berlin", "select"), next);
  expect(await browser.evaluate("city.value")).toBe("1");
});

test("a field that refuses every key but digits holds the new value only", async () => {
  const page =
    await open(`<label>Quantity <input id="qty" value="12"></label><label>Note <textarea id="note">old</textarea></label>
    <script>qty.onkeydown = note.onkeydown = e => { if (!/^[0-9]$/.test(e.key)) e.preventDefault(); }</script>`);
  await browser.act(labelled(page, "Quantity", "fill"), page, "34");
  const next = await browser.observe();
  await browser.act(labelled(next, "Note", "fill"), next, "new");
  expect(await browser.evaluate("[qty.value, note.value]")).toEqual(["34", "new"]);
});

const MAP = `<div id="map" style="height:500px;margin-top:100px">Map</div>
  <script>map.addEventListener("wheel", e => e.preventDefault(), { passive: false })</script>`;

test("a page scrolls past a map that takes the wheel, and its list is read to the end", async () => {
  const shops = Array.from(
    { length: 15 },
    (_, i) => `<li class="card" style="height:80px"><h3>Shop number ${i}</h3><a href="#${i}">Open</a></li>`,
  );
  const page = await open(`${MAP}<ul>${shops.join("")}</ul>`);
  await browser.act(
    find(page, (a) => a.id === "scroll_down"),
    page,
  );
  expect(await browser.evaluate("scrollY")).toBe(560);
  expect((await readEntireList(browser)).list).toMatchObject({ complete: true, count: 15 });
}, 60_000);

test("a locked page and a nested area under the wheel scroll as before", async () => {
  const down = async (page: Page) =>
    browser.act(
      find(page, (a) => a.id === "scroll_down"),
      page,
    );
  await down(await open(`${MAP}<style>body { overflow: hidden }</style><div style="height:2000px"></div>`));
  expect(await browser.evaluate("scrollY")).toBe(0);
  await browser.close();
  await down(
    await open(`<div id="area" style="height:600px;overflow:auto"><div style="height:3000px">Long</div></div>
      <div style="height:900px">Rest</div>`),
  );
  expect(await browser.evaluate("[scrollY, area.scrollTop]")).toEqual([0, 560]);
});

test.each([
  ["another name", "li", (n: string) => `Delete ${n}`],
  ["the same name in a list item", "li", () => "Delete"],
  ["the same name in a plain row", "div", () => "Delete"],
])("a row that shows another item after scrolling to it is not pressed: %s", async (_, tag, name) => {
  // As an order list that puts a new order on top and reuses its elements by position.
  const rows = (names: string[]) =>
    names.map((n) => `<${tag}><b>${n}</b> <button>${name(n)}</button></${tag}>`).join("");
  const page =
    await open(`<div style="height:1500px">Orders</div><div id="list">${rows(["Alice", "Bob", "Carol"])}</div>
    <div style="height:900px"></div><script>addEventListener("scroll", () => {
      ["Dave", "Alice", "Bob"].forEach((n, i) => {
        const row = list.children[i];
        row.firstChild.textContent = n;
        if (row.lastChild.textContent !== "Delete") row.lastChild.textContent = "Delete " + n;
      });
    }, { once: true })</script>`);
  const bob = page.actions.filter((a: Action) => a.kind === "click")[1];
  const choice = { operation: "CLICK", action: bob };
  const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
  await expect(intoView(browser, page, choice, recorder, 1)).rejects.toMatchObject({ changed: ["target_label"] });
  // A row that stayed what it was is brought into view as before.
  await browser.evaluate("scrollTo(0, 0)");
  const again = await browser.observe();
  const same = again.actions.filter((a: Action) => a.kind === "click")[1];
  const moved = await intoView(browser, again, { operation: "CLICK", action: same }, recorder, 1);
  expect(moved.choice.action.node).toBe(same.node);
});

test("the cheapest item is taken by its own button, not by the wish list button before it", async () => {
  const items = [
    ["Basic", "$30"],
    ["Pro", "$20"],
    ["Max", "$50"],
  ].map(
    ([name, price]) => `<li class="card"><h3>${name}</h3><p>${price}</p>
      <button data-n="wish ${name}" aria-label="Add ${name} to wishlist">♡</button><button data-n="${name}">Choose</button></li>`,
  );
  await open(`${LOG}<ul>${items.join("")}</ul>`);
  expect((await solveLowestPrice(browser, null, "Choose the cheapest plan")).ok).toBe(true);
  expect(await browser.evaluate("got.splice(0)")).toEqual(["Pro"]);
}, 30_000);

const OPTIONS: extract.Options = { columns: null, index: null, rows: "raw", within: null, expectCount: null };

async function table(html: string) {
  await open(`<table>${html}</table>`);
  const raw = (await browser.evaluate(extract.expression("table", null))) as extract.Raw;
  return extract.build("table", raw, OPTIONS).records.map((record) => record.values);
}

test("a table's hidden id cell without a header does not shift the columns, and a hidden column stays named", async () => {
  expect(await table(`<tr><th>Name<th>Age<tr><td style="display:none">17<td>Alice<td>30`)).toEqual([
    { Name: "Alice", Age: "30" },
  ]);
  await browser.close();
  expect(
    await table(`<tr><th>Name<th style="display:none">Id<th>Age<tr><td>Alice<td style="display:none">17<td>30`),
  ).toEqual([{ Name: "Alice", Id: "17", Age: "30" }]);
});

test("a dropdown in a table cell is read as its chosen option", async () => {
  expect(
    await table(`<tr><th>Order<th>Status<tr><td>7<td>Now <select><option>Open<option selected>Paid</select>`),
  ).toEqual([{ Order: "7", Status: "Now Paid" }]);
});

test("grid cells inside a wrapper are read, and a cell inside a cell is not a column", async () => {
  await open(`<div role="grid"><div role="row"><span role="columnheader">Name</span><span role="columnheader">Age</span></div>
    <div role="row"><div role="presentation"><span role="gridcell">Alice</span></div><div role="presentation"><span role="gridcell">30</span></div></div>
    <div role="row"><span role="gridcell">Bob <i role="cell">B.</i></span><span role="gridcell">40</span></div></div>`);
  const raw = (await browser.evaluate(extract.expression("table", null))) as extract.Raw;
  expect(extract.build("table", raw, OPTIONS).records.map((record) => record.values)).toEqual([
    { Name: "Alice", Age: "30" },
    { Name: "Bob B.", Age: "40" },
  ]);
});
