/** Regressions found by the fourth audit, round 4: scans beside frames. */

import { afterEach, expect, test } from "vitest";
import { Browser } from "../../src/browser/index.ts";
import { readEntireList, solveLowestPrice } from "../../src/scans/auto-scan.ts";
import { fixture } from "./support.ts";

let browser: Browser;

afterEach(async () => {
  await browser.close();
});

const plan = (name: string, price: number) =>
  `<div class="card"><h3>${name}</h3><p>$${price}/month</p><button onclick="window.got='${name}'">Choose ${name}</button></div>`;

test("a scan of the page's list does not press the Next or Load more of an embedded widget", async () => {
  const widget = fixture(
    "widget.html",
    `<!doctype html><button onclick="parent.postMessage('next','*')">Next</button>
     <button onclick="parent.postMessage('more','*')">Load more</button>`,
  );
  const url = fixture(
    "plans.html",
    `<!doctype html><meta charset=utf-8><title>Plans</title>
     <script>window.pressed = []; addEventListener("message", e => pressed.push(e.data))</script>
     <main>${plan("Alpha", 30)}${plan("Beta", 10)}${plan("Gamma", 20)}</main>
     <iframe src="${widget}" width=300 height=80></iframe>`,
  );
  browser = await Browser.open(url);

  const read = await readEntireList(browser);
  const lowest = await solveLowestPrice(browser);

  expect(await browser.evaluate("pressed")).toEqual([]);
  expect(read.scan).toMatchObject({ complete: true, loadMoreClicks: 0 });
  expect(lowest.ok).toBe(true);
  expect(await browser.evaluate("window.got")).toBe("Beta");
});
