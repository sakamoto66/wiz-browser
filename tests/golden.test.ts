/**
 * What Claude and Jev read is part of the experiment. tests/golden/cases.json holds the reference
 * output, compared character for character. A change to it is an experimental variable:
 * regenerate with `npm run test:golden:update` and record why in the commit message.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, test, vi } from "vitest";
import { toJson } from "../src/core/format.ts";
import { type Page, type Plan, PolicyError } from "../src/core/types.ts";
import { collectedLine, comparedLine, describePlan, recentActions, render } from "../src/output.ts";
import { actionSpace, modelState, valueChoices } from "../src/policies/base.ts";
import { JevPolicy } from "../src/policies/jev.ts";
import {
  buildCollect,
  buildCompare,
  buildDetailLink,
  buildFieldMatch,
  buildMore,
  buildQuestions,
  collectState,
  compareState,
} from "../src/policies/jev-questions.ts";
import { ROOT } from "./helpers.ts";

const GOLDEN = join(ROOT, "tests", "golden");
const pages: Record<string, Page> = JSON.parse(readFileSync(join(GOLDEN, "pages.json"), "utf8"));
// biome-ignore lint/suspicious/noExplicitAny: recorded outputs.
const cases: Record<string, any> = JSON.parse(readFileSync(join(GOLDEN, "cases.json"), "utf8"));

const UPDATE = Boolean(process.env.UPDATE_GOLDEN);
// biome-ignore lint/suspicious/noExplicitAny: recorded outputs.
const recorded: Record<string, any> = { report: {} };

/** Compares with the reference, or records the actual value when regenerating. */
function golden(actual: unknown, ...path: string[]) {
  const key = path.at(-1) as string;
  // biome-ignore lint/suspicious/noExplicitAny: recorded outputs.
  let expected: any = cases;
  // biome-ignore lint/suspicious/noExplicitAny: recorded outputs.
  let record: any = recorded;
  for (const part of path.slice(0, -1)) {
    expected = expected?.[part];
    record[part] ??= {};
    record = record[part];
  }
  record[key] = actual;
  if (!UPDATE) expect(actual).toEqual(expected?.[key]);
}

afterAll(() => {
  if (UPDATE) writeFileSync(join(GOLDEN, "cases.json"), `${JSON.stringify(recorded, null, 2)}\n`);
});

const plan: Plan = {
  goal: "Find a stay",
  values: [
    { label: "Destination", value: "Lisbon" },
    { label: "Name's", value: "O'Neil" },
  ],
  notes: ["Attempt 1 ended with STUCK. Claude: x"],
  attempt: 2,
  service: { description: "A demo", facts: ["Fact one"] },
};
const history = [
  {
    step: 1,
    attempt: 2,
    decided_by: "jev",
    operation: "TYPE_TEXT",
    kind: "fill",
    action: "Destination",
    text: "Lisbon",
    url: "u",
    page_changed: true,
    confidence: 0.5,
  },
  {
    step: 2,
    attempt: 2,
    kind: "human",
    operation: "HUMAN",
    action: "A person did it",
    text: null,
    url: "u",
    page_changed: true,
  },
  {
    step: 3,
    attempt: 2,
    operation: "STALE",
    kind: "stale",
    action: "CLICK 'Go' did not run: x",
    text: null,
    url: "u",
    page_changed: false,
  },
  { step: 4, attempt: 1, kind: "click", operation: "CLICK", action: "Old", text: null, url: "u", page_changed: false },
];

test.each(Object.keys(pages))("page %s renders, states, and asks as recorded", (name) => {
  const page = pages[name];
  const [, targets, controls] = actionSpace(page.actions);
  const [questions, operations] = buildQuestions(
    plan,
    targets,
    controls,
    valueChoices(plan),
    Boolean(page.read),
    false,
    new Map(),
    false,
    Boolean(page.offscreen_tables),
  );
  golden(render(page), name, "render");
  golden(toJson(modelState(page, history, plan)), name, "model_state");
  golden(toJson(questions), name, "questions");
  golden(toJson(operations), name, "operations");
});

test.each(Object.keys(pages))("the request to Jev for page %s is byte for byte as recorded", async (name) => {
  vi.stubEnv("TYPESAFE_API_KEY", "test");
  vi.stubEnv("TYPESAFE_MODEL", undefined);
  let body = "";
  const policy = new JevPolicy({
    fetch: async (_url, init) => {
      body = init.body;
      return { status: 200, json: async () => ({}) };
    },
  });
  await expect(policy.choose(pages[name], plan, history)).rejects.toThrow(PolicyError);
  golden(body, name, "body");
});

test("the comparison and what Jev is told after it are as recorded", () => {
  const page = pages.plans_reveal;
  const [, targets, controls] = actionSpace(page.actions);
  const items = page.actions
    .filter((a: Page) => a.kind === "click")
    .map((action: Page, i: number) => ({ key: String(i + 1), action, context: `${action.label} row` }));
  golden(toJson(buildCompare(plan, "lowest monthly price", null, items)), "compare", "first");
  const best = { label: "Choose Flax", context: "Flax 20 GB €12 Choose Flax", y: 1200, round: 3 };
  golden(toJson(buildCompare(plan, "lowest monthly price", best, items)), "compare", "later");
  golden(toJson(compareState(page, plan)), "compare", "state");
  const compared = {
    criterion: "lowest monthly price",
    best: "Choose Flax — Flax 20 GB €12 Choose Flax",
    rounds: 5,
    stopped: "bottom" as const,
  };
  const after = { ...plan, compared };
  golden(toJson(buildQuestions(after, targets, controls, valueChoices(after), true)[0]), "compare", "questions_after");
  golden(toJson(modelState(page, history, after)), "compare", "model_state_after");
  golden(comparedLine(compared), "compare", "line");
  golden(comparedLine({ ...compared, best: null, stopped: "limit" }), "compare", "line_limit");
  golden(describePlan(after, null), "compare", "describe_plan");
});

test("the collection and what Claude is told after it are as recorded", () => {
  const rows = [
    { key: "1", text: "Tuff 200 GB €11" },
    { key: "2", text: "Shale 200 GB €95" },
  ];
  golden(toJson(buildCollect("200 GB and less than €40 a month", rows)), "collect", "questions");
  const collected = {
    criterion: "200 GB and less than €40 a month",
    items: ["Dolomite 200 GB €38", "Tuff 200 GB €11"],
    matched: 2,
    seen: 40,
    rounds: 6,
    stopped: "bottom" as const,
  };
  golden(collectedLine(collected), "collect", "line");
  golden(collectedLine({ ...collected, matched: 150, stopped: "limit" }), "collect", "line_limit");
  golden(describePlan(plan, null), "collect", "describe_plan");
  const page = pages.plans_reveal;
  golden(toJson(collectState(page, plan, "200 GB and less than €40 a month")), "collect", "state");
  const [, targets, controls] = actionSpace(page.actions);
  const after = {
    ...plan,
    collected,
    steps: [{ instruction: "Type the Plan names value into the Plan names box" }, { instruction: "Press Submit" }],
    values: [{ label: "Plan names", value: "Dolomite, Tuff" }],
  };
  golden(toJson(modelState(page, history, after)), "collect", "model_state_after");
  golden(toJson(buildQuestions(after, targets, controls, valueChoices(after), true)[0]), "collect", "questions_after");
});

test("the drilldown link request is as recorded", async () => {
  const links = [
    { key: "1", name: "出品者 1", path: "/sellers/1" },
    { key: "2", name: "", path: "/items/2" },
  ];
  golden(toJson(buildDetailLink(links.slice(0, 1))), "drilldown", "link_questions_lone");
  vi.stubEnv("TYPESAFE_API_KEY", "test");
  vi.stubEnv("TYPESAFE_MODEL", undefined);
  let body = "";
  const policy = new JevPolicy({
    fetch: async (_url, init) => {
      body = init.body;
      return { status: 200, json: async () => ({}) };
    },
  });
  await expect(policy.detailLink("商品 1 ¥1,200", links)).rejects.toThrow(PolicyError);
  golden(body, "drilldown", "link_body");
});

test("the drilldown fields request is as recorded", async () => {
  const labels = [
    { key: "1", label: "価格" },
    { key: "2", label: "在庫" },
  ];
  golden(toJson(buildFieldMatch(["price"], labels.slice(0, 1))), "drilldown", "field_questions_lone");
  vi.stubEnv("TYPESAFE_API_KEY", "test");
  vi.stubEnv("TYPESAFE_MODEL", undefined);
  let body = "";
  const policy = new JevPolicy({
    fetch: async (_url, init) => {
      body = init.body;
      return { status: 200, json: async () => ({}) };
    },
  });
  await expect(policy.matchFields(["price", "colour"], labels)).rejects.toThrow(PolicyError);
  golden(body, "drilldown", "field_body");
});

test("the control for more items and the scans that pressed it are as recorded", () => {
  const items = [
    { key: "1", action: { kind: "click", label: "Next page", node: 4 }, context: "Page 1 of 4 · Next page" },
  ];
  golden(toJson(buildMore("Next page", items)), "more", "question");
  const compared = {
    criterion: "lowest",
    best: "Choose Tuff — Tuff 200 GB €11",
    rounds: 15,
    stopped: "bottom" as const,
  };
  golden(comparedLine({ ...compared, pages: 3 }), "more", "compared");
  golden(comparedLine({ ...compared, pages: 10, stopped: "pages" }), "more", "compared_pages");
  const collected = {
    criterion: "c",
    items: ["Tuff 200 GB €11"],
    matched: 1,
    seen: 40,
    rounds: 9,
    stopped: "bottom" as const,
  };
  golden(collectedLine({ ...collected, pages: 3 }), "more", "collected");
  golden(describePlan(plan, null), "more", "describe_plan");
});

test("plans and recent actions print as recorded", () => {
  const state = { plan, history, max_attempts: 3, page: pages.tricky };
  golden(describePlan(plan, { focus: ["form", "x"], skip: [] }), "describe_plan");
  golden(describePlan({ goal: "g", values: [] }, null), "describe_plan_goal_only");
  golden(describePlan(plan, { focus: [], skip: ["nav"], read: ["table", "list"] }), "describe_plan_read");
  golden(recentActions(state), "recent_actions");
  golden(recentActions({ ...state, history: [] }), "recent_actions_empty");
});

test("v2: the whole page Jev is given and asked about is as recorded", () => {
  const page = pages.settings_whole;
  const [, targets, controls] = actionSpace(page.actions);
  golden(toJson(modelState(page, history, plan)), "v2", "model_state");
  golden(toJson(buildQuestions(plan, targets, controls, valueChoices(plan), false)[0]), "v2", "questions");
  golden(toJson(buildQuestions(plan, targets, controls, valueChoices(plan), true)[0]), "v2", "questions_read");
  golden(describePlan(plan, null), "v2", "describe_plan");
});
