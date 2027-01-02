/** Regressions in the list scans found by the third audit, on a real headless Chrome. No model calls. */

import { afterEach, expect, test } from "vitest";
import { Browser } from "../../src/browser/index.ts";
import { readEntireList, solveCollectList, solveLowestPrice } from "../../src/scans/auto-scan.ts";
import { nextControlExpression } from "../../src/scans/drilldown/next-control.ts";
import { evaluateUnifiedChecks } from "../../src/service/eval-checks.ts";

let browser: Browser | null = null;
afterEach(async () => {
  await browser?.close();
  browser = null;
});

const open = async (html: string): Promise<Browser> => {
  browser = await Browser.open(`data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>${html}`)}`);
  return browser;
};

/** Plans with a "Choose" button each, `pages` of them at one address. */
const plans = (
  ...pages: [string, string][][]
) => `<table><tbody id="rows"></tbody></table><button id="next">Next page</button>
<form onsubmit="document.body.dataset.sent = 'yes'; return false"><input aria-label="Answer"><button>Submit</button></form><script>
const pages = ${JSON.stringify(pages)}; let page = 0;
const draw = () => {
  rows.innerHTML = pages[page].map(([name, price]) => "<tr><td>" + name + "</td><td>200 GB</td><td>" + price +
    "</td><td><button onclick='document.body.dataset.chosen = this.dataset.name' data-name='" + name + "'>Choose</button></td></tr>").join("");
  next.hidden = page === pages.length - 1;
};
next.onclick = () => { page += 1; draw(); };
draw();
</script>`;
const chosen = () => browser?.evaluate("document.body.dataset.chosen ?? null");

test("the cheapest plan on another page of the same address is not pressed by a namesake button", async () => {
  const page = await open(
    plans(
      [
        ["Alpha", "$9"],
        ["Beta", "$20"],
      ],
      [
        ["Delta", "$40"],
        ["Epsilon", "$50"],
      ],
    ),
  );
  const res = await solveLowestPrice(page);
  expect(res).toMatchObject({ ok: false, chosen: { name: "Alpha" }, scan: { complete: true, pagesVisited: 2 } });
  expect(await chosen()).toBeNull();
}, 60_000);

test.each([
  [
    "a longer name that holds the cheapest one's",
    [
      ["Basic Plus", "$30"],
      ["Basic", "$20"],
      ["Max", "$40"],
    ],
    "Basic",
  ],
  [
    "a price of four digits without a comma",
    [
      ["Pro", "$1299"],
      ["Lite", "$150"],
      ["Mid", "$900"],
    ],
    "Lite",
  ],
  [
    "a struck-out old price",
    [
      ["Alpha", "<s>$100</s> $15"],
      ["Beta", "$20"],
      ["Max", "$30"],
    ],
    "Alpha",
  ],
] as [string, [string, string][], string][])(
  "the cheapest plan is pressed next to %s",
  async (_, rows, name) => {
    const res = await solveLowestPrice(await open(plans(rows)));
    expect(res.ok).toBe(true);
    expect(await chosen()).toBe(name);
  },
  60_000,
);

test("a price written 1.299,00 stops the choice and the answer, and the list is still read", async () => {
  const rows: [string, string][] = [
    ["Alpha", "€1.299,00"],
    ["Beta", "€20.00"],
    ["Gamma", "€30.00"],
  ];
  const page = await open(plans(rows));
  expect(await solveLowestPrice(page)).toMatchObject({ ok: false, chosen: null });
  expect(
    await solveCollectList(page, "List every 200 GB plan under €40", null, {
      policy: {
        scoreNoul: async (_s: Record<string, unknown>, items: { key: string }[]) =>
          new Map(items.map((i) => [i.key, 0.95])),
      },
    }),
  ).toMatchObject({ ok: false, matches: [], notSent: "unreadable_rows" });
  expect(await chosen()).toBeNull();
  expect(await page.evaluate("document.body.dataset.sent ?? null")).toBeNull();
  expect((await readEntireList(page)).list?.count).toBe(3);
}, 60_000);

test("table rows named by a <th> are read; a specification table is not a list", async () => {
  const rows = [1, 2, 3].map((i) => `<tr><th scope="row">${i}</th><td>Item ${i}</td><td>$${i}0</td></tr>`).join("");
  const page = await open(`<table><thead><tr><th>#</th><th>Name</th><th>Price</th></tr></thead>${rows}</table>`);
  expect((await readEntireList(page)).scan.rows.map((r) => [r.name, r.price])).toEqual([
    ["Item 1", 10],
    ["Item 2", 20],
    ["Item 3", 30],
  ]);
  const spec = await page.evaluate(
    `document.body.innerHTML = "<table><tr><th>Price</th><td>$10 a month</td></tr><tr><th>Setup</th><td>$5 one time</td></tr></table>"`,
  );
  expect(spec).toContain("Setup");
  expect((await readEntireList(page)).scan.rows).toEqual([]);
}, 60_000);

test("Japanese controls for more of a list are found, and もっと見る is never followed as a link", async () => {
  const page = await open(`<a href="https://shop.example/p2">次のページ</a>`);
  const find = async (html: string) => {
    await page.evaluate(`document.body.innerHTML = ${JSON.stringify(html)}`);
    return page.evaluate(nextControlExpression());
  };
  const next = { name: "次のページ", href: "https://shop.example/p2" };
  expect(await page.evaluate(nextControlExpression())).toEqual(next);
  expect(await find(`<a href="https://shop.example/news">もっと見る</a>`)).toEqual({ name: "もっと見る", href: null });
  expect(
    await find(`<button>もっと見る</button><div class="pager"><a href="https://shop.example/p2">次のページ</a></div>`),
  ).toEqual(next);
}, 60_000);

test("words in a list, a table and a button below the fold are on the page", async () => {
  const page = await open(
    `<main><p>Top</p><div style="height:3000px"></div><ul><li>在庫切れ</li></ul><table><tr><td>Grand total</td></tr></table><button>Pay now</button></main>`,
  );
  const checks = ["text:在庫切れ", "text:Grand total", "text:Pay now", "not:text:在庫切れ", "not:text:Refused"];
  const { items } = await evaluateUnifiedChecks(await page.observe(), checks, page, null, null);
  expect(items.map((i) => i.verdict)).toEqual(["PASS", "PASS", "PASS", "FAIL", "PASS"]);
}, 60_000);
