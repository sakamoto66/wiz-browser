/** The numeric guard when a request is fitted to the token budget, and when the press goes by Vision. No model or Chrome. */

import { join } from "node:path";
import { expect, test } from "vitest";
import { type Actor, runAgent } from "../src/agent/index.ts";
import { Recorder } from "../src/core/metrics.ts";
import { type Action, Decision, type ModelCall, type Page, type Plan } from "../src/core/types.ts";
import { fitChoose, TOKEN_BUDGET } from "../src/policies/jev-fit.ts";
import { chooseRequest } from "../src/policies/tasks/choose.ts";
import { tmpPath } from "./helpers.ts";

const FIELD = { id: "f", kind: "fill", label: "Quantity", node: 1, value: "1" };
const ORDER = { id: "c", kind: "click", label: "Place order", node: 2 };

/**
 * A long list of options, all at the same distance, with the confirm button last: the way a page of add buttons
 * ahead of "Place order" pushes it out of the fitted request first.
 */
function bigPage(count: number, ask: boolean): Page {
  const options = Array.from({ length: count }, (_, i) => ({
    id: `o${i}`,
    kind: "click",
    label: `Choose the shipping option number ${i} with a long descriptive label for the delivery window`,
    node: 100 + i,
    at: "0px",
  }));
  return {
    url: "u",
    title: "t",
    text: "x",
    actions: [FIELD, ...options, ORDER],
    ...(ask ? { ask_finalizes: true } : {}),
  };
}

const plan: Plan = { goal: "order 3", values: [{ label: "Quantity", value: "3" }] };
const values = new Map([["Quantity", { label: "Quantity", value: "3" }]]);

test("A: with ask_finalizes on a large page, the confirm button can be left out of the fitted request", () => {
  const build = (page: Page) => chooseRequest("m", plan, [], values, new Map())(page);
  const plain = fitChoose(bigPage(100, false), build, TOKEN_BUDGET);
  const marked = fitChoose(bigPage(100, true), build, TOKEN_BUDGET);
  const offered = (fitted: { page: Page }) => fitted.page.actions?.some((a: Action) => a.label === "Place order");
  expect(plain.dropped).toBe(0);
  expect(offered(plain)).toBe(true);
  expect(marked.dropped).toBeGreaterThan(0);
  expect(offered(marked)).toBe(false);
});

/** The page as given; Jev answers NOT_VISIBLE first, then DONE. */
async function vision(page: Page) {
  const acts: string[] = [];
  let chooses = 0;
  const browser: Actor = {
    observe: async () => page,
    fresh: async () => true,
    act: async (action: Page) => {
      acts.push(String(action.label));
    },
    screenshotJpeg: async () => "/9j/AAAA",
  };
  const policy = {
    name: "jev",
    calls: [] as ModelCall[],
    config: () => ({}),
    choose: async () => {
      chooses++;
      return chooses === 1 ? new Decision("NOT_VISIBLE", null, { wanted: "Place order" }) : new Decision("DONE");
    },
    locateBox: async () => ({
      visible: 0.95,
      box: { left: 0.1, right: 0.2, top: 0.5, bottom: 0.55 },
      confidence: 0.9,
    }),
  };
  const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
  const result = await runAgent(browser, policy as never, plan, recorder);
  recorder.close();
  return { result, acts };
}

test("B: a Vision click on a finalizing control is not made while the number differs", async () => {
  const page: Page = { url: "u", title: "t", text: "x", actions: [{ ...FIELD, value: "1" }, ORDER] };
  const { result, acts } = await vision(page);
  expect(acts).toEqual([]);
  expect(result.outcome).not.toBe("DONE");
});

test("C: with the numbers agreeing, a Vision press is still made", async () => {
  const page: Page = { url: "u", title: "t", text: "x", actions: [{ ...FIELD, value: "3" }, ORDER] };
  const { acts } = await vision(page);
  expect(acts).toEqual(["Place order"]);
});
