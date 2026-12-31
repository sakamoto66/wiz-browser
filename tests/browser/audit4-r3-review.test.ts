/** Neighbours that the round 3 fixes of the fourth audit broke, found by its review. */

import { afterEach, expect, test } from "vitest";
import { Browser } from "../../src/browser/index.ts";
import type { Page } from "../../src/core/types.ts";
import { readEntireList, solveLowestPrice } from "../../src/scans/auto-scan.ts";
import { find, fixture } from "./support.ts";

let browser: Browser;

afterEach(async () => {
  await browser.close();
});

async function open(body: string): Promise<Page> {
  browser = await Browser.open(fixture("page.html", `<!doctype html><meta charset=utf-8><title>Page</title>${body}`));
  return browser.observe();
}

test.each([
  ["Compare all prices and pick the cheapest", "Compare"],
  ["比較して最安のプランを選んで", "お気に入り"],
])(
  "a goal that only says to compare does not ask for a mark button: %s",
  async (goal, mark) => {
    const cards = [
      ["Alpha plan", 30],
      ["Beta plan", 10],
    ].map(
      ([name, price]) => `<li class=card><h3>${name}</h3> $${price} <button>${mark}</button> <button>Choose</button>`,
    );
    await open(`<script>window.got=[];addEventListener("click",e=>got.push(e.target.textContent),true)</script>
    <ul>${cards.join("")}</ul>`);
    expect((await solveLowestPrice(browser, null, goal)).ok).toBe(true);
    expect(await browser.evaluate("got")).toEqual(["Choose"]);
  },
  60_000,
);

test("a header written in <td> with a number does not turn the rows named by a <th> into totals", async () => {
  const plans = [1, 2, 3].map((i) => `<tr><th>Plan ${i}</th><td>$${i}0</td><td>${i}</td></tr>`);
  await open(`<table><tr><td>Plan</td><td>Price 2026</td><td>Seats</td></tr>${plans.join("")}</table>`);
  expect((await readEntireList(browser)).list).toMatchObject({ count: 3 });
}, 60_000);

test("a list that scrolls itself with the wheel is scrolled alone until its end, then the page", async () => {
  let page = await open(`<div id=box style="height:600px;overflow:hidden"><div style="height:1400px">list</div></div>
    <div style="height:900px">footer</div>
    <script>box.addEventListener("wheel", e => { e.preventDefault(); box.scrollTop += e.deltaY }, { passive: false })</script>`);
  const down = async () => {
    await browser.act(
      find(page, (a) => a.id === "scroll_down"),
      page,
    );
    page = await browser.observe();
    return browser.evaluate("[scrollY > 0, box.scrollTop]");
  };
  expect(await down()).toEqual([false, 560]);
  expect(await down()).toEqual([false, 800]);
  expect(await down()).toEqual([true, 800]);
});
