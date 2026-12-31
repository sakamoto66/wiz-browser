/** Lists that were read right before the audits and not after them. Real Chrome, no models. */

import { afterEach, expect, test } from "vitest";
import { Browser } from "../../src/browser/index.ts";
import { extractRowsScript, type ScannedRow } from "../../src/scans/auto-scan-rows.ts";

let browser: Browser | null = null;

afterEach(async () => {
  await browser?.close();
  browser = null;
});

const pricesOf = async (html: string): Promise<[string, number | null][]> => {
  browser = await Browser.open(`data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>${html}`)}`);
  const { rows } = (await browser.evaluate(extractRowsScript())) as { rows: ScannedRow[] };
  return rows.map((row) => [row.name, row.price]);
};

const cells = (...values: string[]) => values.map((value) => `<td>${value}</td>`).join("");

test("a total named by a <th> below plain rows is not an item", async () => {
  const orders = `<tr>${cells("Order A", "12/01", "$12")}</tr><tr>${cells("Order B", "12/02", "$34")}</tr>`;
  const sums = `<tr><th>Subtotal</th>${cells("", "$46")}</tr><tr><th>合計</th>${cells("", "$50")}</tr>`;
  expect(await pricesOf(`<table>${orders}${sums}</table>`)).toEqual([
    ["Order A", 12],
    ["Order B", 34],
  ]);
});

test("rows named by a <th> stay items, also when it spans several rows", async () => {
  const named = `<tr><th>Plan A</th>${cells("x", "$1")}</tr><tr><th>Plan B</th>${cells("x", "$2")}</tr>`;
  const grouped =
    `<tr><th rowspan="2">East</th>${cells("Apple", "$3")}</tr><tr>${cells("Orange", "$4")}</tr>` +
    `<tr><th>West</th>${cells("Grape", "$5")}</tr>`;
  const header = `<tr>${cells("Plan", "Kind", "Price")}</tr>`;
  const found = await pricesOf(`<table>${header}${named}</table><table>${grouped}</table>`);
  expect(found.map(([, price]) => price)).toEqual([1, 2, 3, 4, 5]);
});

test("raised cents beside a struck-out price are read as in the other rows", async () => {
  const item = (name: string, cents: string, old = "") =>
    `<li><h3>${name}</h3><span>$</span><span>1</span><sup>${cents}</sup> ${old}</li>`;
  const found = await pricesOf(
    `<ul>${item("Plan A", "99", "<s>$31</s>")}${item("Plan B", "49", "<s>$32</s>")}${item("Plan C", "79")}</ul>`,
  );
  // As shown, $199 for a raised 99: the order is right, and it is the same for every row.
  expect(found).toEqual([
    ["Plan A", 199],
    ["Plan B", 149],
    ["Plan C", 179],
  ]);
});

test("a raised footnote or a badge beside a struck-out price is not cents", async () => {
  const item = (name: string, price: string) =>
    `<li><h3>${name}</h3><s>$30</s><span>$${price}</span><sup>1</sup><span>60% off</span></li>`;
  expect(await pricesOf(`<ul>${item("Plan A", "14")}${item("Plan B", "15")}</ul>`)).toEqual([
    ["Plan A", 14],
    ["Plan B", 15],
  ]);
});
