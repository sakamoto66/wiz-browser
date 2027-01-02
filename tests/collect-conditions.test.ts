/** Press-safety stage 2 (design section 6): code reads numeric conditions, Jev confirms them,
 *  ambiguous amounts or mixed currencies stop the send, and a held send hands the list to the loop. */

import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { Attempt } from "../src/agent/attempt.ts";
import { type Actor, ESCALATE } from "../src/agent/outcomes.ts";
import type { ScanPressGate } from "../src/agent/press-scan.ts";
import { runPrePerceptionScans } from "../src/agent/scans.ts";
import { AgentState } from "../src/agent/state.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Page, Plan } from "../src/core/types.ts";
import { solveCollectList } from "../src/scans/auto-scan.ts";
import { type NumericCondition, parseNumericConditions } from "../src/scans/collect-conditions.ts";
import { hasUnparsedAmount, rowMatchesConditions } from "../src/scans/collect-judge.ts";
import { tmpPath } from "./helpers.ts";

interface RowSpec {
  name: string;
  gb: number | null;
  price: number | null;
  cur?: string;
  text?: string;
  page?: number;
  featured?: boolean;
}

function makeRows(specs: RowSpec[]) {
  return specs.map((s) => {
    const cur = s.cur ?? "€";
    return {
      key: `${s.name.toLowerCase()}|${s.gb}|${s.price}`,
      name: s.name,
      text: s.text ?? `${s.name} ${s.gb} GB ${cur}${s.price}`,
      price: s.price,
      storageGb: s.gb,
      buttonText: `Choose ${s.name}`,
      pageUrl: `https://plans.test/list?p=${s.page ?? 1}`,
      scrollY: 0,
      inFeatured: s.featured ?? false,
    };
  });
}

const answerActions = (value = "") => [
  { id: "f1", kind: "fill", node: 90, label: "Plan names", value },
  { id: "s1", kind: "click", node: 91, label: "Submit" },
];

function collectHarness(specs: RowSpec[]) {
  const rows = makeRows(specs);
  const sent = { fills: [] as string[], submits: 0 };
  const browser: Actor = {
    observe: async (): Promise<Page> => ({
      url: "https://plans.test/list?p=1",
      title: "Plans",
      text: "Plans",
      scroll: { y: 0, height: 600 },
      h: 600,
      actions: answerActions(sent.fills.at(-1)),
    }),
    fresh: async () => true,
    act: async (a, _p, text) => {
      if (a.kind === "fill") sent.fills.push(text ?? "");
      if (a.label === "Submit") sent.submits += 1;
    },
    goto: async () => {},
    evaluate: async (js: string) =>
      js.includes("parseRow")
        ? { rows, leftOut: false, scrollY: 0, scrollHeight: 600, innerHeight: 600 }
        : { h: 600, rows: rows.length },
  };
  return { browser, rows, sent };
}

function policy(score: number) {
  const seen: { state: Record<string, unknown>; purpose?: string; keys: string[] }[] = [];
  return {
    seen,
    scoreNoul: async (state: Record<string, unknown>, items: { key: string }[], purpose?: string) => {
      seen.push({ state, purpose, keys: items.map((i) => i.key) });
      return new Map(items.map((i) => [i.key, score]));
    },
  };
}

/** A Jev stand-in that actually reads the goal: it refuses when the goal asks for something
 *  (a name prefix) that the rendered conditions do not mention. */
function readingPolicy() {
  return {
    scoreNoul: async (state: Record<string, unknown>, items: { key: string }[]) => {
      const goal = String(state.goal ?? "");
      const conditions = String(state.conditions ?? "");
      const unmentioned = /starts with|始まる/.test(goal) && !/starts with|始まる/.test(conditions);
      return new Map(items.map((i) => [i.key, unmentioned ? 0.1 : 0.95]));
    },
  };
}

const baseRows: RowSpec[] = [
  { name: "Alpha", gb: 200, price: 30 },
  { name: "Beta", gb: 100, price: 35 },
  { name: "Gamma", gb: 200, price: 50 },
  { name: "Delta", gb: 50, price: 10 },
];

describe("parseNumericConditions", () => {
  test("reads English word operators, bare storage equality, and TB conversion", () => {
    expect(parseNumericConditions("find every plan with 200 GB of storage that costs less than €40 a month")).toEqual([
      { field: "storageGb", op: "=", value: 200 },
      { field: "price", op: "<", value: 40, currency: "€" },
    ]);
    expect(parseNumericConditions("at least 100 GB and at most $50")).toEqual([
      { field: "storageGb", op: ">=", value: 100 },
      { field: "price", op: "<=", value: 50, currency: "$" },
    ]);
    expect(parseNumericConditions("100 GB or more, and €40 or less")).toEqual([
      { field: "storageGb", op: ">=", value: 100 },
      { field: "price", op: "<=", value: 40, currency: "€" },
    ]);
    expect(parseNumericConditions("more than $5, exactly 1 TB")).toEqual([
      { field: "price", op: ">", value: 5, currency: "$" },
      { field: "storageGb", op: "=", value: 1024 },
    ]);
    expect(parseNumericConditions("storage >= 100 GB and price < €40")).toEqual([
      { field: "storageGb", op: ">=", value: 100 },
      { field: "price", op: "<", value: 40, currency: "€" },
    ]);
  });

  test("reads Japanese operators before and after the number", () => {
    expect(parseNumericConditions("100GB以上で40ドル未満のプランをすべて送信")).toEqual([
      { field: "storageGb", op: ">=", value: 100 },
      { field: "price", op: "<", value: 40, currency: "$" },
    ]);
    expect(parseNumericConditions("200GBを超えるものか、€40超のもの")).toEqual([
      { field: "storageGb", op: ">", value: 200 },
      { field: "price", op: ">", value: 40, currency: "€" },
    ]);
    expect(parseNumericConditions("ちょうど200GBで€40に等しいもの")).toEqual([
      { field: "storageGb", op: "=", value: 200 },
      { field: "price", op: "=", value: 40, currency: "€" },
    ]);
    expect(parseNumericConditions("50GB以下のプランで30ユーロ以下")).toEqual([
      { field: "storageGb", op: "<=", value: 50 },
      { field: "price", op: "<=", value: 30, currency: "€" },
    ]);
  });

  test("a condition in a negated clause is dropped, never flipped; fixed idioms are kept", () => {
    // Fixed comparison idioms keep their meaning and are read as written.
    expect(parseNumericConditions("not more than $40, 100 GB")).toEqual([
      { field: "price", op: "<=", value: 40, currency: "$" },
      { field: "storageGb", op: "=", value: 100 },
    ]);
    expect(parseNumericConditions("not less than €40")).toEqual([
      { field: "price", op: ">=", value: 40, currency: "€" },
    ]);
    expect(parseNumericConditions("no more than €40")).toEqual([
      { field: "price", op: "<=", value: 40, currency: "€" },
    ]);
    expect(parseNumericConditions("no less than €40")).toEqual([
      { field: "price", op: ">=", value: 40, currency: "€" },
    ]);
    // Any other negation or exclusion in the same sentence/clause drops the condition instead of
    // flipping it: the amount then stays unparsed and blocks the send as a leftover.
    expect(parseNumericConditions("plans that don't cost more than $40")).toEqual([]);
    expect(parseNumericConditions("find plans whose price isn't below $40")).toEqual([]);
    expect(parseNumericConditions("exclude plans under $40")).toEqual([]);
    expect(parseNumericConditions("under $40 excluded")).toEqual([]);
    // The first bound is clean and kept; the negated second bound is dropped (and its amount
    // then blocks the send as a leftover).
    expect(parseNumericConditions("plans over 100 GB but not over 200 GB")).toEqual([
      { field: "storageGb", op: ">", value: 100 },
    ]);
    expect(parseNumericConditions("100 GB 超ではない")).toEqual([]);
    expect(parseNumericConditions("100GB以上ではないプラン")).toEqual([]);
    expect(parseNumericConditions("200GBではないプラン")).toEqual([]);
    expect(parseNumericConditions("not exactly €40")).toEqual([]);
    expect(parseNumericConditions("200GBを除くプラン")).toEqual([]);
    expect(parseNumericConditions("€40以下じゃないもの")).toEqual([]);
    expect(parseNumericConditions("100GB以上ではありません")).toEqual([]);
    expect(parseNumericConditions("200GB以外のプラン")).toEqual([]);
    expect(parseNumericConditions("other than 200 GB")).toEqual([]);
    expect(parseNumericConditions("without a price over $40")).toEqual([]);
    // A negation in a different sentence, with no condition in it, does not block the next one.
    expect(parseNumericConditions("Do not change anything else. List every 200 GB plan under €40 and submit.")).toEqual(
      [
        { field: "storageGb", op: "=", value: 200 },
        { field: "price", op: "<", value: 40, currency: "€" },
      ],
    );
  });

  test("cheaper-than phrasings in English and Japanese are read as price conditions", () => {
    expect(parseNumericConditions("at least 100 GB and cheaper than $40")).toEqual([
      { field: "storageGb", op: ">=", value: 100 },
      { field: "price", op: "<", value: 40, currency: "$" },
    ]);
    expect(parseNumericConditions("月額が€40より安く200GB以上")).toEqual([
      { field: "price", op: "<", value: 40, currency: "€" },
      { field: "storageGb", op: ">=", value: 200 },
    ]);
  });

  test("amounts the parser did not use are reported as left over", () => {
    expect(hasUnparsedAmount("between $10 and $40 with 100 GB")).toBe(true);
    expect(hasUnparsedAmount("List every 200 GB plan under €40 and save $5")).toBe(true);
    expect(hasUnparsedAmount("200GBではないプランで€40未満")).toBe(true);
    expect(hasUnparsedAmount("List every 200 GB plan under €40")).toBe(false);
    expect(hasUnparsedAmount("not more than $40, 100 GB")).toBe(false);
    expect(hasUnparsedAmount("List eco plans")).toBe(false);
  });

  test("boundary comparisons are exact in code", () => {
    const row = { storageGb: 100, price: 40 };
    const cond = (partial: Partial<NumericCondition>): NumericCondition => ({
      field: "storageGb",
      op: "=",
      value: 100,
      ...partial,
    });
    expect(rowMatchesConditions(row, [cond({ op: ">=" })])).toBe(true);
    expect(rowMatchesConditions(row, [cond({ op: ">" })])).toBe(false);
    expect(rowMatchesConditions(row, [cond({ field: "price", op: "<=", value: 40 })])).toBe(true);
    expect(rowMatchesConditions(row, [cond({ field: "price", op: "<", value: 40 })])).toBe(false);
    expect(rowMatchesConditions(row, [cond({ field: "price", op: "=", value: 40 })])).toBe(true);
    expect(rowMatchesConditions({ storageGb: null, price: 40 }, [cond({})])).toBe(false);
  });
});

describe("solveCollectList stage 2", () => {
  test("readable conditions are confirmed by Jev and sent", async () => {
    const { browser, sent } = collectHarness(baseRows);
    const p = policy(0.95);
    const res = await solveCollectList(browser, "List every plan with at least 100 GB under €40 and submit", null, {
      policy: p,
    });
    expect(res.ok).toBe(true);
    expect(res.matches).toEqual(["Alpha", "Beta"]);
    expect(sent.fills).toEqual(["Alpha, Beta"]);
    expect(sent.submits).toBe(1);
    expect(p.seen).toHaveLength(1);
    expect(p.seen[0].purpose).toBe("collect_check");
    expect(p.seen[0].keys).toEqual(["collect_ok"]);
    expect(JSON.stringify(p.seen[0].state.conditions)).toContain("€40");
  });

  test("Japanese readable conditions are sent", async () => {
    const { browser, sent } = collectHarness(baseRows);
    const res = await solveCollectList(browser, "100GB以上で€40未満のものをすべて送信", null, {
      policy: policy(0.95),
    });
    expect(res.ok).toBe(true);
    expect(res.matches).toEqual(["Alpha", "Beta"]);
    expect(sent.submits).toBe(1);
  });

  test("a condition code cannot read (name starts with G) is not sent", async () => {
    const { browser, sent } = collectHarness([
      { name: "Garnet", gb: 200, price: 20 },
      { name: "Alpha", gb: 200, price: 30 },
    ]);
    const res = await solveCollectList(
      browser,
      "List every 200 GB plan under €40 whose name starts with G and submit",
      null,
      { policy: readingPolicy() },
    );
    expect(res).toMatchObject({ ok: false, notSent: "conditions_unconfirmed" });
    expect(sent.fills).toEqual([]);
    expect(sent.submits).toBe(0);
  });

  test("numeric plus unreadable conditions mixed together are not sent", async () => {
    const { browser, sent } = collectHarness(baseRows);
    const res = await solveCollectList(
      browser,
      "List every plan with at least 100 GB under €40 whose name starts with G and submit",
      null,
      { policy: readingPolicy() },
    );
    expect(res).toMatchObject({ ok: false, notSent: "conditions_unconfirmed" });
    expect(res.conditions).toHaveLength(2);
    expect(sent.fills).toEqual([]);
    expect(sent.submits).toBe(0);
  });

  test("no numeric conditions at all is not sent", async () => {
    const { browser, sent } = collectHarness(baseRows);
    const p = policy(0.95);
    const res = await solveCollectList(browser, "List eco plans and submit them", null, { policy: p });
    expect(res).toMatchObject({ ok: false, notSent: "no_conditions", matches: [] });
    expect(p.seen).toEqual([]);
    expect(sent.fills).toEqual([]);
    expect(sent.submits).toBe(0);
  });

  test("collect_ok below 0.7 neither fills nor submits; exactly 0.7 sends", async () => {
    const low = collectHarness(baseRows);
    const denied = await solveCollectList(low.browser, "List every 200 GB plan under €40 and submit", null, {
      policy: policy(0.69),
    });
    expect(denied).toMatchObject({ ok: false, notSent: "conditions_unconfirmed" });
    expect(low.sent.fills).toEqual([]);
    expect(low.sent.submits).toBe(0);

    const edge = collectHarness(baseRows);
    const ok = await solveCollectList(edge.browser, "List every 200 GB plan under €40 and submit", null, {
      policy: policy(0.7),
    });
    expect(ok.ok).toBe(true);
    expect(edge.sent.submits).toBe(1);
  });

  test("without a policy that can be asked, nothing is sent", async () => {
    const noPolicy = collectHarness(baseRows);
    const res = await solveCollectList(noPolicy.browser, "List every 200 GB plan under €40 and submit");
    expect(res).toMatchObject({ ok: false, notSent: "conditions_unconfirmed" });
    expect(noPolicy.sent.fills).toEqual([]);
    expect(noPolicy.sent.submits).toBe(0);

    const empty = collectHarness(baseRows);
    const res2 = await solveCollectList(empty.browser, "List every 200 GB plan under €40 and submit", null, {
      policy: {},
    });
    expect(res2.ok).toBe(false);
    expect(empty.sent.fills).toEqual([]);
    expect(empty.sent.submits).toBe(0);
  });

  test("a row with two amounts whose reading changes the judgement is not sent", async () => {
    const { browser, sent } = collectHarness([
      { name: "Weird", gb: 200, price: 5, cur: "$", text: "Weird 200 GB $5 $40" },
      { name: "Alpha", gb: 200, price: 30, cur: "$" },
    ]);
    const res = await solveCollectList(browser, "List every 200 GB plan less than $40 and submit", null, {
      policy: policy(0.95),
    });
    expect(res).toMatchObject({ ok: false, notSent: "amount_ambiguous" });
    expect(sent.fills).toEqual([]);
    expect(sent.submits).toBe(0);
  });

  test("two amounts that judge the same way do not block the send", async () => {
    const { browser, sent } = collectHarness([
      { name: "Weird", gb: 200, price: 5, cur: "$", text: "Weird 200 GB $5 $10" },
      { name: "Alpha", gb: 200, price: 30, cur: "$" },
    ]);
    const res = await solveCollectList(browser, "List every 200 GB plan less than $40 and submit", null, {
      policy: policy(0.95),
    });
    expect(res.ok).toBe(true);
    expect(res.matches).toEqual(["Weird", "Alpha"]);
    expect(sent.submits).toBe(1);
  });

  test("mixed currencies are not sent", async () => {
    const { browser, sent } = collectHarness([
      { name: "Alpha", gb: 200, price: 30, cur: "€" },
      { name: "Beta", gb: 200, price: 20, cur: "$" },
    ]);
    const res = await solveCollectList(browser, "List every 200 GB plan under €40 and submit", null, {
      policy: policy(0.95),
    });
    expect(res).toMatchObject({ ok: false, notSent: "mixed_currencies" });
    expect(sent.fills).toEqual([]);
    expect(sent.submits).toBe(0);
  });

  test("a submit refused by the gate leaves no filled answer behind", async () => {
    const { browser, sent } = collectHarness(baseRows);
    let seq = 0;
    const gate: ScanPressGate = {
      before: async (action) => (action.kind === "click" ? { refused: "gate refused the submit" } : { seq: ++seq }),
      after: () => {},
      fail: () => {},
      unknown: () => {},
    };
    const res = await solveCollectList(browser, "List every 200 GB plan under €40 and submit", null, {
      policy: policy(0.95),
      gate,
    });
    expect(res.ok).toBe(false);
    expect(sent.submits).toBe(0);
    expect(sent.fills).toEqual(["Alpha", ""]);
  });

  test("the fixed idiom bound is judged the right way round at the boundary", async () => {
    const { browser, sent } = collectHarness([
      { name: "Alpha", gb: 200, price: 40, cur: "$" },
      { name: "Beta", gb: 200, price: 50, cur: "$" },
      { name: "Gamma", gb: 100, price: 30, cur: "$" },
    ]);
    const res = await solveCollectList(browser, "List every 200 GB plan not more than $40 and submit", null, {
      policy: policy(0.95),
    });
    expect(res).toMatchObject({ ok: true, matches: ["Alpha"] });
    expect(sent.submits).toBe(1);

    // The same bound phrased with a negation outside the idiom is dropped, so its amount is a
    // leftover and nothing is sent, even with an approving policy.
    const ja = collectHarness(baseRows);
    const resJa = await solveCollectList(ja.browser, "100GB超ではないプランをすべて送信", null, {
      policy: policy(0.95),
    });
    expect(resJa).toMatchObject({ ok: false, notSent: "leftover_numbers" });
    expect(ja.sent.fills).toEqual([]);
    expect(ja.sent.submits).toBe(0);

    const contracted = collectHarness([
      { name: "Alpha", gb: 200, price: 30, cur: "$" },
      { name: "Beta", gb: 200, price: 50, cur: "$" },
    ]);
    const resContracted = await solveCollectList(
      contracted.browser,
      "List every 200 GB plan that doesn't cost more than $40 and submit",
      null,
      { policy: policy(0.95) },
    );
    expect(resContracted).toMatchObject({ ok: false, notSent: "leftover_numbers" });
    expect(contracted.sent.fills).toEqual([]);
    expect(contracted.sent.submits).toBe(0);
  });

  test("a negated equality leaves its amount unparsed, so nothing is sent", async () => {
    const { browser, sent } = collectHarness(baseRows);
    const res = await solveCollectList(browser, "200GBではないプランで€40未満をすべて送信", null, {
      policy: policy(0.95),
    });
    expect(res).toMatchObject({ ok: false, notSent: "leftover_numbers" });
    expect(sent.fills).toEqual([]);
    expect(sent.submits).toBe(0);
  });

  test("amounts no condition uses stop the send even when Jev approves", async () => {
    const range = collectHarness([
      { name: "Alpha", gb: 100, price: 30, cur: "$" },
      { name: "Beta", gb: 100, price: 50, cur: "$" },
    ]);
    const resRange = await solveCollectList(range.browser, "between $10 and $40 with 100 GB and submit", null, {
      policy: policy(0.95),
    });
    expect(resRange).toMatchObject({ ok: false, notSent: "leftover_numbers" });
    expect(range.sent.fills).toEqual([]);
    expect(range.sent.submits).toBe(0);

    const saving = collectHarness(baseRows);
    const resSaving = await solveCollectList(
      saving.browser,
      "List every 200 GB plan under €40 and save $5 and submit",
      null,
      { policy: policy(0.95) },
    );
    expect(resSaving).toMatchObject({ ok: false, notSent: "leftover_numbers" });
    expect(saving.sent.fills).toEqual([]);
    expect(saving.sent.submits).toBe(0);
  });

  test("currency codes and postposed symbols in rows are not missed by the currency check", async () => {
    const cases: { specs: RowSpec[]; goal: string; notSent: string }[] = [
      {
        specs: [
          { name: "Alpha", gb: 200, price: 30, cur: "$", text: "Alpha 200 GB EUR 30" },
          { name: "Beta", gb: 200, price: 20, cur: "$" },
        ],
        goal: "List every 200 GB plan less than $40 and submit",
        notSent: "mixed_currencies",
      },
      {
        specs: [
          { name: "Alpha", gb: 200, price: 30, cur: "$", text: "Alpha 200 GB 30€" },
          { name: "Beta", gb: 200, price: 20, cur: "$" },
        ],
        goal: "List every 200 GB plan less than $40 and submit",
        notSent: "mixed_currencies",
      },
      {
        specs: [
          { name: "Alpha", gb: 200, price: 30, cur: "$", text: "Alpha 200 GB $30 (CHF 28)" },
          { name: "Beta", gb: 200, price: 20, cur: "$" },
        ],
        goal: "List every 200 GB plan less than $40 and submit",
        notSent: "mixed_currencies",
      },
      {
        specs: [
          { name: "Alpha", gb: 200, price: 30, cur: "$", text: "Alpha 200 GB USD 55 $30" },
          { name: "Beta", gb: 200, price: 20, cur: "$" },
        ],
        goal: "List every 200 GB plan less than $40 and submit",
        notSent: "amount_ambiguous",
      },
      {
        // A known code after the amount is recognised as that currency, so it still mixes with € rows.
        specs: [
          { name: "Alpha", gb: 200, price: 30, cur: "$", text: "Alpha 200 GB 30 USD" },
          { name: "Beta", gb: 200, price: 35, cur: "€" },
        ],
        goal: "List every 200 GB plan less than $40 and submit",
        notSent: "mixed_currencies",
      },
    ];
    for (const { specs, goal, notSent } of cases) {
      const { browser, sent } = collectHarness(specs);
      const res = await solveCollectList(browser, goal, null, { policy: policy(0.95) });
      expect(res).toMatchObject({ ok: false, notSent });
      expect(sent.fills).toEqual([]);
      expect(sent.submits).toBe(0);
    }
  });

  test("a stale submit ran nothing, so the filled answer is cleared like a gate refusal", async () => {
    const rows = makeRows(baseRows);
    const sent = { fills: [] as string[], submits: 0 };
    const browser: Actor = {
      observe: async (): Promise<Page> => ({
        url: "https://plans.test/list?p=1",
        title: "Plans",
        text: "Plans",
        scroll: { y: 0, height: 600 },
        h: 600,
        actions: answerActions(sent.fills.at(-1)),
      }),
      // The submit goes stale: StalePage means nothing was executed (browser act contract).
      fresh: async (_page, action) => String(action?.label ?? "") !== "Submit",
      act: async (a, _p, text) => {
        if (a.kind === "fill") sent.fills.push(text ?? "");
        if (a.label === "Submit") sent.submits += 1;
      },
      goto: async () => {},
      evaluate: async (js: string) =>
        js.includes("parseRow")
          ? { rows, leftOut: false, scrollY: 0, scrollHeight: 600, innerHeight: 600 }
          : { h: 600, rows: rows.length },
    };
    const res = await solveCollectList(browser, "List every 200 GB plan under €40 and submit", null, {
      policy: policy(0.95),
    });
    expect(res.ok).toBe(false);
    expect(res.notSent).toBe("press_failed");
    expect(res.detail).toContain("nothing was submitted");
    // The filled answer is cleared, and the submit itself was never acted on here.
    expect(sent.fills).toEqual(["Alpha", ""]);
    expect(sent.submits).toBe(0);
  });

  test("a matched row that cannot be found after reopening its page is not sent", async () => {
    const rows = makeRows([
      { name: "Alpha", gb: 200, price: 30, page: 1 },
      { name: "Gamma", gb: 200, price: 35, page: 2 },
    ]);
    let pageNum = 1;
    let hideGamma = false;
    const sent = { fills: [] as string[], submits: 0 };
    const browser: Actor = {
      observe: async (): Promise<Page> => ({
        url: `https://plans.test/list?p=${pageNum}`,
        title: "Plans",
        text: "Plans",
        scroll: { y: 0, height: 600 },
        h: 600,
        actions: [
          ...answerActions(),
          ...(pageNum === 1 ? [{ id: "next", kind: "click", node: 92, label: "Next page" }] : []),
        ],
      }),
      fresh: async () => true,
      act: async (a, _p, text) => {
        if (a.label === "Next page") pageNum = 2;
        if (a.kind === "fill") sent.fills.push(text ?? "");
        if (a.label === "Submit") sent.submits += 1;
      },
      goto: async (u) => {
        if (u.includes("p=2")) hideGamma = true;
        pageNum = u.includes("p=2") ? 2 : 1;
      },
      evaluate: async (js: string) => {
        if (!js.includes("parseRow")) return { h: 600, rows: 2 };
        const shown = rows.filter((r) => r.pageUrl.endsWith(`p=${pageNum}`));
        return {
          rows: hideGamma ? shown.filter((r) => r.name !== "Gamma") : shown,
          leftOut: false,
          scrollY: 0,
          scrollHeight: 600,
          innerHeight: 600,
        };
      },
    };
    const res = await solveCollectList(browser, "List every 200 GB plan under €40 and submit", null, {
      policy: policy(0.95),
    });
    expect(res).toMatchObject({ ok: false, notSent: "row_not_found" });
    expect(sent.fills).toEqual([]);
    expect(sent.submits).toBe(0);
  });
});

describe("conditions code cannot read are held even when Jev always approves", () => {
  async function run(goal: string, specs: RowSpec[] = baseRows) {
    const { browser, sent } = collectHarness(specs);
    const res = await solveCollectList(browser, goal, null, { policy: policy(0.99) });
    return { res, sent };
  }

  test.each([
    // A negation or exclusion after the condition, past the first two words.
    "Find plans under €40; 200 GB plans are excluded and submit",
    "Find plans under €40, 200 GB is not wanted and submit",
    "200GBのプランは除く。€40未満のプランを送信",
    "€40未満のものは除く。全プラン送信",
    "40ユーロを超えない価格のものを全部送信",
    "40ユーロ以下でない プランを全部送信",
    // Comparisons after or before an amount that code does not read.
    "200GBまでのプランを送信",
    "200GB以内のプランを送信",
    "List every plan with 200 GB or fewer and submit",
    "List every plan with 200 GB or larger and submit",
    "List every plan with 200 GB of storage or more and submit",
    "List every plan with 200GB+ and submit",
    "List every plan with about 200 GB and submit",
    "約200GBのプランを送信",
    // Wording that narrows or widens the conditions.
    "Find the cheapest 200 GB plan and submit its name",
    "200GBで一番安いプランを送信",
    "List plans with at least two hundred GB that cost less than €40 and submit",
    "List plans with at least a terabyte under €40 and submit",
    "List every plan that costs under €40 or has 200 GB and submit",
    "200GB以上または€40未満のプランを送信",
    "List every plan with at least 2 GB of RAM under €40 and submit",
    "List every plan with 200 GB of bandwidth under €40 and submit",
    // Exclusions worded without a negation.
    "List plans under €40 apart from the 200 GB ones and submit",
    "List plans under €40 and submit. Skip plans over 100 GB.",
    // European number writing.
    "List every plan that costs at least €1.500 and submit",
    "List every plan with at least 1,5 TB and submit",
  ])("%s", async (goal) => {
    const { res, sent } = await run(goal);
    expect(res.ok).toBe(false);
    expect(sent.fills).toEqual([]);
    expect(sent.submits).toBe(0);
  });

  test("より多い is read as more than, not as equality", async () => {
    expect(parseNumericConditions("50GBより多いプラン")).toEqual([{ field: "storageGb", op: ">", value: 50 }]);
    expect(parseNumericConditions("€40より少ない")).toEqual([{ field: "price", op: "<", value: 40, currency: "€" }]);
  });

  test.each([
    [
      "a row with several storage figures that judge differently",
      "Alpha 1 TB bandwidth, 200 GB storage $10",
      "List every plan with at least 400 GB under $40 and submit",
      "amount_ambiguous",
    ],
    [
      "a monthly row against a yearly limit",
      "Alpha 200 GB $9.99/month",
      "List every 200 GB plan under $100 per year and submit",
      "amount_ambiguous",
    ],
    [
      "an Australian dollar row",
      "Alpha 200 GB A$30",
      "List every 200 GB plan under $40 and submit",
      "mixed_currencies",
    ],
    [
      "a rupee amount beside a dollar one",
      "Alpha 200 GB ₹500 ($6)",
      "List every 200 GB plan under $40 and submit",
      "mixed_currencies",
    ],
    [
      "a lowercase code",
      "Alpha 200 GB $30 (45 eur)",
      "List every 200 GB plan under $40 and submit",
      "mixed_currencies",
    ],
    [
      "a currency word before the amount",
      "Alpha 200 GB $30 · euro 25",
      "List every 200 GB plan under $40 and submit",
      "mixed_currencies",
    ],
  ])("%s is not sent", async (_name, text, goal, notSent) => {
    const gb = text.includes("TB") ? 1024 : 200;
    const { res, sent } = await run(goal, [{ name: "Alpha", gb, price: 9, cur: "$", text }]);
    expect(res).toMatchObject({ ok: false, notSent });
    expect(sent.submits).toBe(0);
  });

  test("a row whose storage is written 1,5 TB is not sent", async () => {
    const { res, sent } = await run("List every plan with at least 2 TB under $40 and submit", [
      { name: "Alpha", gb: 5120, price: 10, cur: "$", text: "Alpha 1,5 TB $10" },
    ]);
    expect(res).toMatchObject({ ok: false, notSent: "unreadable_rows" });
    expect(sent.submits).toBe(0);
  });

  test("the words of a normal instruction do not hold the send", async () => {
    expect((await run("以下の手順で、200GBで€40未満のプランをすべて送信")).res.ok).toBe(true);
    expect((await run("List every 200 GB plan under €40 and press Submit at most once")).res.ok).toBe(true);
  });

  test("product abbreviations before a number are not currency codes", async () => {
    const { res, sent } = await run("List every 200 GB plan under $40 and submit", [
      { name: "Alpha", gb: 200, price: 30, cur: "$", text: "Alpha SSD 200 GB USB 3.0 RAM 16 DDR4 $30" },
    ]);
    expect(res.ok).toBe(true);
    expect(sent.submits).toBe(1);
  });

  test("two answer fields are not guessed between", async () => {
    const { browser, sent } = collectHarness(baseRows);
    const observe = browser.observe;
    browser.observe = async () => {
      const page = await observe();
      return { ...page, actions: [{ id: "q", kind: "fill", node: 80, label: "Search" }, ...(page.actions ?? [])] };
    };
    const res = await solveCollectList(browser, "List every 200 GB plan under €40 and submit", null, {
      policy: policy(0.99),
    });
    expect(res).toMatchObject({ ok: false, notSent: "no_form" });
    expect(sent.fills).toEqual([]);
  });

  test("a submit a read-only session refuses leaves the field untouched", async () => {
    const { browser, sent } = collectHarness(baseRows);
    const res = await solveCollectList(
      browser,
      "List every 200 GB plan under €40 and submit",
      (a) => (a.label === "Submit" ? "submits a form" : null),
      { policy: policy(0.99) },
    );
    expect(res).toMatchObject({ ok: false, outcome: "READ_ONLY" });
    expect(sent.fills).toEqual([]);
  });
});

describe("second review round: wording that sent a wrong set", () => {
  async function run(goal: string, specs: RowSpec[] = baseRows) {
    const { browser, sent } = collectHarness(specs);
    const res = await solveCollectList(browser, goal, null, { policy: policy(0.99) });
    return { res, sent };
  }

  test.each([
    "200GB以上のプランで、月額€40より少ないものは含まず送信",
    "200GB以上のプランで、月額€40より少ないものは抜いて送信",
    "200GB以上のプランで、月額€40以下でも無く送信",
    "Find plans with 200 GB of storage, excluding any that cost no more than €40 a month and submit",
    "Find plans with 200 GB of storage, except those not more than €40 and submit",
    "Submit plans not including ones that cost no less than €40 a month",
    "Find plans with 200 GB of storage, skipping the ones costing less than €40 a month, and submit",
    "Find plans with 200 GB of storage, ignoring those under €40, and submit",
    "Submit 200 GB plans instead of plans that cost less than €40 a month",
    "Submit 200 GB plans, with the exclusion of ones under €40",
    "Submit 200 GB plans rather than ones under €40",
    "Submit 200 GB plans minus ones under €40",
    "Find every plan with storage exceeding 100 GB and submit",
    "Find every plan with storage beyond 100 GB and submit",
    "Find every plan with storage in excess of 100 GB and submit",
    "100GB強のプランを送信",
    "Submit plans that cost at or above €35",
    "Submit plans that cost at or below €35",
    "Submit plans that cost less than or equal to €35",
    "Submit plans with approx. 200 GB",
    "Submit plans with ~200 GB",
    "Submit plans with close to 200 GB",
    "200GB位のプランを送信",
    "Submit plans that cost neither less than €30 nor more than €50",
    "Submit the priciest 200 GB plan",
    "Submit the fewest 200 GB plans",
  ])("%s", async (goal) => {
    const { res, sent } = await run(goal);
    expect(res.ok).toBe(false);
    expect(sent.fills).toEqual([]);
    expect(sent.submits).toBe(0);
  });

  test.each(["per week", "/ day", "per 3 months", "quarterly"])(
    "a row priced %s is not compared with a monthly limit",
    async (period) => {
      const { res, sent } = await run("List every 200 GB plan under €40 a month and submit", [
        { name: "Alpha", gb: 200, price: 30, text: `Alpha 200 GB €30 ${period}` },
      ]);
      expect(res).toMatchObject({ ok: false, notSent: "amount_ambiguous" });
      expect(sent.submits).toBe(0);
    },
  );

  test.each([
    ["a support term in years", "List every 200 GB plan under €40 a month and submit", "includes 1 year of support"],
  ])("%s is not a billing period", async (_name, goal, note) => {
    const { res, sent } = await run(goal, [{ name: "Alpha", gb: 200, price: 30, text: `Alpha 200 GB €30 ${note}` }]);
    expect(res).toMatchObject({ ok: true });
    expect(sent.submits).toBe(1);
  });

  test.each([
    ["200GBで月額€40未満のプランをすべて送信", "年払い"],
    ["200GBで月額€40未満のプランをすべて送信", "(1年契約)"],
    ["200GBで月額€40未満のプランをすべて送信", "(年間サポート付き)"],
    ["200GBで€40未満(月払い)のプランをすべて送信", "per year"],
    ["List every 200 GB plan under €40 per-month and submit", "per annum"],
    ["List every 200 GB plan under €40 a month and submit", "p.a."],
    ["List every 200 GB plan under €40 a month and submit", "for 12 months"],
  ])("%s does not send a row priced %s", async (goal, period) => {
    const { res, sent } = await run(goal, [{ name: "Alpha", gb: 200, price: 30, text: `Alpha 200 GB €30 ${period}` }]);
    expect(res.ok).toBe(false);
    expect(sent.submits).toBe(0);
  });

  test.each(["200GBで月額€40以下は何も変更しないで送信", "Submit 200 GB plans under €40 rather than ones under €40"])(
    "%s is held",
    async (goal) => {
      expect((await run(goal)).sent.submits).toBe(0);
    },
  );

  test.each([
    "List every 200 GB plan under €40 and press Submit at or near the top of the page",
    "Rather than typing one by one, list every 200 GB plan under €40 and submit",
    "The plans beyond the first page count too. List every 200 GB plan under €40 and submit",
  ])("%s is still sent", async (goal) => {
    expect((await run(goal)).res.ok).toBe(true);
  });

  test("a search form with its own submit button is never taken for the answer form", async () => {
    const { browser, sent } = collectHarness(baseRows);
    browser.observe = async (): Promise<Page> => ({
      url: "https://plans.test/list?p=1",
      title: "Plans",
      text: "Plans",
      scroll: { y: 0, height: 600 },
      h: 600,
      actions: [
        { id: "q", kind: "fill", node: 80, label: "Search plans", value: "", form: "find" },
        { id: "go", kind: "click", node: 81, label: "Submit search", form: "find" },
        { id: "f1", kind: "fill", node: 90, label: "Plan names", value: "", form: "answer" },
        { id: "s1", kind: "click", node: 91, label: "Done", form: "answer" },
      ],
    });
    const res = await solveCollectList(browser, "List every 200 GB plan under €40 and submit", null, {
      policy: policy(0.99),
    });
    expect(res).toMatchObject({ ok: false, notSent: "no_form" });
    expect(sent.fills).toEqual([]);
    expect(sent.submits).toBe(0);
  });

  test("being told to change nothing else does not drop the conditions", async () => {
    const { res, sent } = await run(
      "200GBで€40未満のプランの名前を全部入力して送信し、それ以外は変更しないでください。",
    );
    expect(res).toMatchObject({ ok: true, matches: ["Alpha"] });
    expect(sent.submits).toBe(1);
  });

  test("a search box outside the answer form does not stop the send", async () => {
    const { browser, sent } = collectHarness(baseRows);
    browser.observe = async (): Promise<Page> => ({
      url: "https://plans.test/list?p=1",
      title: "Plans",
      text: "Plans",
      scroll: { y: 0, height: 600 },
      h: 600,
      actions: [
        { id: "q", kind: "fill", node: 80, label: "Search", value: "", form: "find" },
        ...answerActions(sent.fills.at(-1)).map((a) => ({ ...a, form: "answer" })),
      ],
    });
    const res = await solveCollectList(browser, "List every 200 GB plan under €40 and submit", null, {
      policy: policy(0.99),
    });
    expect(res.ok).toBe(true);
    expect(sent.fills).toEqual(["Alpha"]);
  });
});

describe("third review round: the answer field, the submit and what is left behind", () => {
  const goal = "List every 200 GB plan under €40 and submit";

  function harness(actions: () => Page["actions"], onAct?: (label: string) => void) {
    const h = collectHarness(baseRows);
    const pressed: string[] = [];
    h.browser.observe = async (): Promise<Page> => ({
      url: "https://plans.test/list?p=1",
      title: "Plans",
      text: "Plans",
      scroll: { y: 0, height: 600 },
      h: 600,
      // The page reports what was typed into a field, as the real observation does.
      actions: (actions() as { kind: string }[]).map((a) =>
        a.kind === "fill" ? { ...a, value: h.sent.fills.at(-1) ?? "" } : a,
      ),
    });
    const act = h.browser.act;
    h.browser.act = async (a, p, text, token) => {
      if (a.kind === "click") pressed.push(String(a.label));
      onAct?.(a.kind === "fill" ? "fill" : String(a.label));
      await act(a, p, text, token);
    };
    return { ...h, pressed };
  }

  const solve = (browser: Actor, refuse: Parameters<typeof solveCollectList>[2] = null) =>
    solveCollectList(browser, goal, refuse, { policy: policy(0.99) });

  test("another control is never pressed when the submit disappears after filling", async () => {
    let filled = false;
    const h = harness(
      () => [
        answerActions()[0],
        filled ? { id: "s1", kind: "click", node: 99, label: "Send feedback" } : answerActions()[1],
      ],
      (what) => {
        if (what === "fill") filled = true;
      },
    );
    const res = await solve(h.browser);
    expect(res).toMatchObject({ ok: false, notSent: "press_failed" });
    expect(h.pressed).toEqual([]);
    expect(h.sent.fills).toEqual(["Alpha", ""]);
  });

  test("a submit drawn again by the fill is still pressed", async () => {
    let filled = false;
    const h = harness(
      () => [answerActions()[0], { id: "s2", kind: "click", node: filled ? 99 : 91, label: "Submit" }],
      (what) => {
        if (what === "fill") filled = true;
      },
    );
    expect(await solve(h.browser)).toMatchObject({ ok: true });
    expect(h.pressed).toEqual(["Submit"]);
  });

  test("an answer field drawn again, and so emptied, is not submitted", async () => {
    let filled = false;
    const h = harness(
      () => [{ ...answerActions()[0], node: filled ? 98 : 90 }, answerActions()[1]],
      (what) => {
        if (what === "fill") filled = true;
      },
    );
    expect(await solve(h.browser)).toMatchObject({ ok: false, notSent: "press_failed" });
    expect(h.pressed).toEqual([]);
  });

  test("two submit-like controls are not guessed between, with one field", async () => {
    const h = harness(() => [
      answerActions()[0],
      { id: "fb", kind: "click", node: 95, label: "Send feedback" },
      answerActions()[1],
    ]);
    expect(await solve(h.browser)).toMatchObject({ ok: false, notSent: "no_form" });
    expect(h.sent.fills).toEqual([]);
  });

  test.each([
    ["a lone search box", { label: "Search", form: "find" }, { label: "Send" }],
    ["a field in another form than the submit", { label: "Your email", form: "news" }, { label: "Send" }],
  ])("%s is not filled", async (_name, fill, submit) => {
    const h = harness(() => [
      { id: "f1", kind: "fill", node: 90, value: "", ...fill },
      { id: "s1", kind: "click", node: 91, ...submit },
    ]);
    expect(await solve(h.browser)).toMatchObject({ ok: false, notSent: "no_form" });
    expect(h.sent.fills).toEqual([]);
  });

  test("a submit refused as read-only after filling leaves the field empty", async () => {
    let filled = false;
    const h = harness(answerActions, (what) => {
      if (what === "fill") filled = true;
    });
    const res = await solve(h.browser, (a) => (filled && a.label === "Submit" ? "submits a form" : null));
    expect(res).toMatchObject({ ok: false, outcome: "READ_ONLY" });
    expect(h.sent.fills).toEqual(["Alpha", ""]);
  });

  test("an observation that fails after filling leaves the field empty and still throws", async () => {
    let failNext = false;
    const h = harness(
      () => {
        if (failNext) {
          failNext = false;
          throw new Error("observe failed");
        }
        return answerActions();
      },
      (what) => {
        if (what === "fill" && !h.sent.fills.length) failNext = true;
      },
    );
    await expect(solve(h.browser)).rejects.toThrow("observe failed");
    expect(h.sent.fills).toEqual(["Alpha", ""]);
  });

  test("a row that cannot be found again leaves the browser on the start address", async () => {
    const rows = makeRows([
      { name: "Alpha", gb: 200, price: 30, page: 1 },
      { name: "Gamma", gb: 200, price: 35, page: 2 },
    ]);
    let pageNum = 1;
    let reopened = false;
    const browser: Actor = {
      observe: async (): Promise<Page> => ({
        url: `https://plans.test/list?p=${pageNum}`,
        title: "Plans",
        text: "Plans",
        scroll: { y: 0, height: 600 },
        h: 600,
        actions: [
          ...answerActions(),
          ...(pageNum === 1 ? [{ id: "next", kind: "click", node: 92, label: "Next page" }] : []),
        ],
      }),
      fresh: async () => true,
      act: async (a) => {
        if (a.label === "Next page") pageNum = 2;
      },
      goto: async (u) => {
        pageNum = u.includes("p=2") ? 2 : 1;
        reopened ||= pageNum === 2;
      },
      evaluate: async (js: string) => {
        if (!js.includes("parseRow")) return { h: 600, rows: 2 };
        const shown = rows.filter((r) => r.pageUrl.endsWith(`p=${pageNum}`));
        return { rows: reopened ? [] : shown, leftOut: false, scrollY: 0, scrollHeight: 600, innerHeight: 600 };
      },
    };
    expect(await solve(browser)).toMatchObject({ ok: false, notSent: "row_not_found" });
    expect(pageNum).toBe(1);
  });
});

describe("third review round: periods, currencies and exclusions", () => {
  async function run(goal: string, text: string) {
    const { browser, sent } = collectHarness([{ name: "Alpha", gb: 200, price: 30, text }]);
    const res = await solveCollectList(browser, goal, null, { policy: policy(0.99) });
    return { res, sent };
  }
  const monthly = "List every 200 GB plan under €40 a month and submit";

  test.each([
    [monthly, "Alpha 200 GB €30 for 1 year"],
    [monthly, "Alpha 200 GB €30 / 1 year"],
    [monthly, "Alpha 200 GB €30 (2-year plan)"],
    [monthly, "Alpha 200 GB €30 for 3 months"],
    [monthly, "Alpha 200 GB €30 for 1 year of support"],
    [monthly, "Alpha 200 GB €30 (zł 120)"],
    [monthly, "Alpha 200 GB €30 (Rp 450,000)"],
    ["List every 200 GB plan under €40 for one year and submit", "Alpha 200 GB €30 a month"],
    ["List every 200 GB plan under €40 a year and submit", "Alpha 200 GB €30 (month-to-month)"],
    [monthly, "Alpha 200 GB €30 RMB 200"],
    [monthly, "Alpha 200 GB €30 (kr 300)"],
    [monthly, "Alpha 200 GB €30 (Rs. 1,999)"],
    ["List every 200 GB plan under €40 and excluding Zeta, then submit", "Alpha 200 GB €30"],
    ["List every 200 GB plan under €40 but except Zeta and submit", "Alpha 200 GB €30"],
  ])("%s / %s is not sent", async (goal, text) => {
    const { res, sent } = await run(goal, text);
    expect(res.ok).toBe(false);
    expect(sent.submits).toBe(0);
  });

  test.each([
    [monthly, "Alpha Weekly Digest 200 GB €30 a month"],
    [monthly, "Alpha Daily Deals 200 GB €30, ships in a day"],
    [monthly, "Alpha €30 a month 200 GB storage Support every day Change any time"],
    [monthly, "Alpha 200 GB €30 a month, support 7 days a week"],
    ["200GBで月額€40以下(税抜き)のプランをすべて送信", "Alpha 200 GB €30"],
    ["200GBで月額€40以下(送料含まず)のプランをすべて送信", "Alpha 200 GB €30"],
  ])("%s / %s is sent", async (goal, text) => {
    expect((await run(goal, text)).res.ok).toBe(true);
  });
});

describe("fourth review round: both directions", () => {
  const goal = "List every 200 GB plan under €40 a month and submit";

  async function run(text: string, asked = goal) {
    const { browser, sent } = collectHarness([{ name: "Alpha", gb: 200, price: 30, text }]);
    const res = await solveCollectList(browser, asked, null, { policy: policy(0.99) });
    return { res, sent };
  }

  test.each([
    ["Alpha 200 GB €30 per mo", "List every 200 GB plan under €400 a year and submit"],
    ["Alpha 200 GB €30 per yr", goal],
    ["Alpha 200 GB Weekly €30 plan", goal],
    ["Alpha 200 GB Quarterly billing €30", goal],
    ["Alpha 200 GB €30 for 12 months", goal],
    ["Alpha 200 GB €30 per month for 12 months", "List every 200 GB plan under €400 a year and submit"],
  ])("%s is not sent for %s", async (text, asked) => {
    const { res, sent } = await run(text, asked);
    expect(res.ok).toBe(false);
    expect(sent.submits).toBe(0);
  });

  test.each([
    "Alpha 200 GB €30 per month for 12 months",
    "Alpha 200 GB €30 a month, Daily backups and a Weekly Digest included",
  ])("%s is sent", async (text) => {
    expect((await run(text)).res.ok).toBe(true);
  });

  test("a field emptied in place after filling is not submitted", async () => {
    const { browser, sent } = collectHarness(baseRows);
    const observe = browser.observe;
    browser.observe = async () => {
      const page = await observe();
      return { ...page, actions: answerActions() }; // the page has thrown the typed value away
    };
    const res = await solveCollectList(browser, goal, null, { policy: policy(0.99) });
    expect(res).toMatchObject({ ok: false, notSent: "press_failed" });
    expect(sent.submits).toBe(0);
  });

  test("a link that says send is neither counted nor pressed", async () => {
    const { browser, sent } = collectHarness(baseRows);
    const observe = browser.observe;
    browser.observe = async () => {
      const page = await observe();
      const link = { id: "l1", kind: "click", node: 70, role: "link", label: "Send feedback" };
      return { ...page, actions: [link, ...(page.actions ?? [])] };
    };
    const res = await solveCollectList(browser, goal, null, { policy: policy(0.99) });
    expect(res.ok).toBe(true);
    expect(sent.submits).toBe(1);
  });
});

describe("scans hand-off", () => {
  function scanRun(goal: string, scoreNoul: (key: string) => number, withPagerParts = false) {
    const specs: RowSpec[] = [
      { name: "Alpha", gb: 200, price: 30 },
      { name: "Beta", gb: 50, price: 10 },
    ];
    const rows = makeRows(specs);
    const sent = { fills: 0, submits: 0 };
    const browser: Actor = {
      observe: async (): Promise<Page> => ({
        url: "https://plans.test/list?p=1",
        title: "Plans",
        text: "Plans",
        scroll: { y: 0, height: 600 },
        h: 600,
        actions: answerActions(),
      }),
      fresh: async () => true,
      act: async (a) => {
        if (a.kind === "fill") sent.fills += 1;
        if (a.label === "Submit") sent.submits += 1;
      },
      goto: async () => {},
      evaluate: async (js: string) => {
        if (js.includes("__wizFind")) return { rows: [], height: 600 };
        if (js.includes("hasVirtualBox")) return { count: 3, hasPrices: true, hasStorage: false, hasVirtualBox: false };
        if (js.includes("__pagerFacts") && withPagerParts) {
          return {
            currentPage: 1,
            maxPage: 3,
            numbers: [1, 2, 3],
            hasNumberSequence: true,
            hasPagerRegion: true,
            hasPrev: false,
            prevDisabled: false,
            hasNextShape: true,
            nextDisabled: false,
            hasUnknownAfterCurrent: false,
            hasLoadMore: false,
            loadMoreDisabled: false,
            partsPresent: true,
            statedTotal: null,
            innerScroll: { found: false, atTop: true, atBottom: true },
          };
        }
        if (js.includes("parseRow")) return { rows, leftOut: false, scrollY: 0, scrollHeight: 600, innerHeight: 600 };
        return { h: 600, rows: rows.length };
      },
    };
    const recorder = new Recorder(join(tmpPath(), "collect-handoff.jsonl"));
    const plan: Plan = { goal, values: [] };
    const run = new Attempt({
      browser,
      policy: {
        name: "stub",
        calls: [],
        config: () => ({}),
        scoreNoul: async (_s: Record<string, unknown>, items: { key: string }[]) =>
          new Map(items.map((i) => [i.key, scoreNoul(i.key)])),
        perceive: async () => ({
          goalDone: 0,
          hasBlocker: 0,
          scores: new Map(),
          destructive: new Map(),
          fillValue: null,
          confidence: 0,
        }),
      },
      plan,
      recorder,
      history: [],
      onChange: () => {},
      page: { url: "https://plans.test/list?p=1", title: "Plans", text: "Plans", actions: answerActions() },
      decisions: 0,
      started: performance.now(),
    });
    const state = new AgentState();
    state.scanMode = "collect";
    return { run, state, recorder, sent };
  }

  test("conditions Jev will not confirm: the read list goes to the normal loop, nothing is filled", async () => {
    const { run, state, recorder, sent } = scanRun("List every 200 GB plan under €40 and submit", () => 0.2);
    try {
      const out = await runPrePerceptionScans(run, state, 1, {}, null);
      expect(out).toBeNull();
      expect(sent.fills).toBe(0);
      expect(sent.submits).toBe(0);
      expect(run.tacticalHints.join("\n")).toContain("Alpha");
      expect(run.tacticalHints.join("\n")).toContain("nothing is submitted");
    } finally {
      recorder.close();
    }
  });

  test("a list that was not read to its end still escalates with the reason", async () => {
    const { run, state, recorder, sent } = scanRun("List every 200 GB plan under €40 and submit", () => 0.95, true);
    try {
      const out = await runPrePerceptionScans(run, state, 1, {}, null);
      expect(out).not.toBeNull();
      if (out && "done" in out) {
        expect(out.done.outcome).toBe(ESCALATE);
        expect(out.done.detail).toContain("not read to its end");
        expect(out.done.list?.complete).toBe(false);
      }
      expect(sent.fills).toBe(0);
      expect(sent.submits).toBe(0);
    } finally {
      recorder.close();
    }
  });
});
