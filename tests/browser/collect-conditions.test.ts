/** Press-safety stage 2 (design section 6) on a real headless Chrome: numeric conditions are
 *  code-read and Jev-confirmed before anything is filled or submitted. No model calls. */

import { afterEach, expect, test } from "vitest";
import { Browser } from "../../src/browser/index.ts";
import { solveCollectList } from "../../src/scans/auto-scan.ts";

let browser: Browser | null = null;
afterEach(async () => {
  await browser?.close();
  browser = null;
});

const open = async (html: string): Promise<Browser> => {
  await browser?.close();
  browser = await Browser.open(`data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>${html}`)}`);
  return browser;
};

const policy = (score: number) => ({
  scoreNoul: async (_s: Record<string, unknown>, items: { key: string }[]) => new Map(items.map((i) => [i.key, score])),
});

/** One table page with an answer form; rows are [name, storage cell, price cell]. */
const plans = (rows: [string, string, string][]) => `<table><tbody>
${rows.map(([name, gb, price]) => `<tr><td>${name}</td><td>${gb}</td><td>${price}</td></tr>`).join("")}
</tbody></table>
<form id="answer" onsubmit="document.body.dataset.sent = this.elements.names.value; return false">
<label>Plan names <input name="names"></label><button type="submit">Submit</button></form>`;

const sent = () => browser?.evaluate("document.body.dataset.sent ?? null");
const fieldValue = () => browser?.evaluate("document.querySelector('input[name=names]').value");

const base: [string, string, string][] = [
  ["Alpha", "200 GB", "€30"],
  ["Beta", "100 GB", "€35"],
  ["Gamma", "200 GB", "€50"],
  ["Delta", "50 GB", "€10"],
];

test("readable English and Japanese numeric conditions are filled and submitted", async () => {
  const page = await open(plans(base));
  const en = await solveCollectList(page, "List every plan with at least 100 GB under €40 and submit", null, {
    policy: policy(0.95),
  });
  expect(en).toMatchObject({ ok: true, matches: ["Alpha", "Beta"] });
  expect(await sent()).toBe("Alpha, Beta");

  const page2 = await open(plans(base));
  const ja = await solveCollectList(page2, "100GB以上で€40未満のものをすべて送信", null, {
    policy: policy(0.95),
  });
  expect(ja).toMatchObject({ ok: true, matches: ["Alpha", "Beta"] });
  expect(await sent()).toBe("Alpha, Beta");
}, 60_000);

test("collect_ok below 0.7 leaves the field empty and sends nothing", async () => {
  const page = await open(plans(base));
  const res = await solveCollectList(page, "List every 200 GB plan under €40 and submit", null, {
    policy: policy(0.4),
  });
  expect(res).toMatchObject({ ok: false, notSent: "conditions_unconfirmed" });
  expect(await sent()).toBeNull();
  expect(await fieldValue()).toBe("");
}, 60_000);

test("without a policy that can be asked, nothing is filled or submitted", async () => {
  const page = await open(plans(base));
  const res = await solveCollectList(page, "List every 200 GB plan under €40 and submit");
  expect(res).toMatchObject({ ok: false, notSent: "conditions_unconfirmed" });
  expect(await sent()).toBeNull();
  expect(await fieldValue()).toBe("");
}, 60_000);

test("a name-prefix condition the code cannot read is not sent", async () => {
  const page = await open(
    plans([
      ["Garnet", "200 GB", "€20"],
      ["Alpha", "200 GB", "€30"],
    ]),
  );
  const reading = {
    scoreNoul: async (state: Record<string, unknown>, items: { key: string }[]) => {
      const goal = String(state.goal ?? "");
      const conditions = String(state.conditions ?? "");
      const unmentioned = /starts with/.test(goal) && !/starts with/.test(conditions);
      return new Map(items.map((i) => [i.key, unmentioned ? 0.1 : 0.95]));
    },
  };
  const res = await solveCollectList(
    page,
    "List every 200 GB plan under €40 whose name starts with G and submit",
    null,
    {
      policy: reading,
    },
  );
  expect(res).toMatchObject({ ok: false, notSent: "conditions_unconfirmed" });
  expect(await sent()).toBeNull();
  expect(await fieldValue()).toBe("");
}, 60_000);

test("a row with two amounts that judge differently ($5 $40 against under $40) is not sent", async () => {
  const page = await open(
    plans([
      ["Weird", "200 GB", "$5 $40"],
      ["Alpha", "200 GB", "$30"],
    ]),
  );
  const res = await solveCollectList(page, "List every 200 GB plan less than $40 and submit", null, {
    policy: policy(0.95),
  });
  expect(res).toMatchObject({ ok: false, notSent: "amount_ambiguous" });
  expect(await sent()).toBeNull();
  expect(await fieldValue()).toBe("");
}, 60_000);

test("the fixed idiom bound is judged at the boundary, and a negated bound is not sent", async () => {
  const page = await open(
    plans([
      ["Alpha", "200 GB", "$40"],
      ["Beta", "200 GB", "$50"],
    ]),
  );
  const res = await solveCollectList(page, "List every 200 GB plan not more than $40 and submit", null, {
    policy: policy(0.95),
  });
  expect(res).toMatchObject({ ok: true, matches: ["Alpha"] });
  expect(await sent()).toBe("Alpha");

  const page2 = await open(plans(base));
  const ja = await solveCollectList(page2, "100GB超ではないプランをすべて送信", null, { policy: policy(0.95) });
  expect(ja).toMatchObject({ ok: false, notSent: "leftover_numbers" });
  expect(await sent()).toBeNull();
  expect(await fieldValue()).toBe("");
}, 60_000);

test("a row whose amount carries a currency code is not sent against a $-goal", async () => {
  const page = await open(
    plans([
      ["Alpha", "200 GB", "EUR 30"],
      ["Beta", "200 GB", "$20"],
    ]),
  );
  const res = await solveCollectList(page, "List every 200 GB plan less than $40 and submit", null, {
    policy: policy(0.95),
  });
  expect(res.ok).toBe(false);
  expect(await sent()).toBeNull();
  expect(await fieldValue()).toBe("");
}, 60_000);

test("rows in mixed currencies are not sent", async () => {
  const page = await open(
    plans([
      ["Alpha", "200 GB", "€30"],
      ["Beta", "200 GB", "$20"],
    ]),
  );
  const res = await solveCollectList(page, "List every 200 GB plan under €40 and submit", null, {
    policy: policy(0.95),
  });
  expect(res).toMatchObject({ ok: false, notSent: "mixed_currencies" });
  expect(await sent()).toBeNull();
  expect(await fieldValue()).toBe("");
}, 60_000);

test.each([
  [
    "1,000 GB is a thousand, not zero",
    "1,000 GB",
    "€20",
    "List every plan with at most 500 GB and submit",
    "no_matches",
  ],
  [
    "€1.100 under €1,200 is not judged as 1.1",
    "200 GB",
    "€1.299",
    "List every 200 GB plan under €40 and submit",
    "unreadable_rows",
  ],
])(
  "%s",
  async (_name, gb, price, goal, notSent) => {
    const page = await open(plans([["Alpha", gb, price]]));
    const res = await solveCollectList(page, goal, null, { policy: policy(0.99) });
    expect(res).toMatchObject({ ok: false, notSent });
    expect(await sent()).toBeNull();
  },
  60_000,
);
