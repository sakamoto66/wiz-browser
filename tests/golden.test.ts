/**
 * What the host agent and Jev read is part of the experiment. tests/golden/cases.json holds the reference
 * output, compared character for character. A change to it is an experimental variable:
 * regenerate with `npm run test:golden:update` and record why in the commit message.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, test, vi } from "vitest";
import { buildAllUsableCandidates, selectBalancedCandidates, summarizeZones } from "../src/agent/facts/candidates.ts";
import { extractDomFacts } from "../src/agent/facts/dom-facts.ts";
import { AgentState } from "../src/agent/state.ts";
import { toJson } from "../src/core/format.ts";
import { type Action, type Page, type PerceptionRequest, type Plan, PolicyError } from "../src/core/types.ts";
import { describePlan, recentActions, render } from "../src/output.ts";
import { JevPolicy } from "../src/policies/jev.ts";
import { buildPerceptionRequest, buildZoneQuestions } from "../src/policies/perception.ts";
import { buildDetailLink, buildFieldMatch } from "../src/policies/tasks/drilldown.ts";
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
  notes: ["Attempt 1 ended with STUCK. Host: x"],
  checkpoints: [{ expect: ["text:Lisbon"], on_fail: "continue_work" }],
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

async function perceptionRequestFor(page: Page): Promise<PerceptionRequest> {
  const usable = buildAllUsableCandidates((page.actions ?? []) as Action[], plan.goal);
  const candidates = selectBalancedCandidates(usable, plan.goal, 34);
  const facts = await extractDomFacts({
    page,
    goal: plan.goal,
    candidates,
    state: new AgentState(),
    serviceFacts: plan.service?.facts,
  });
  return {
    goal: plan.goal,
    page,
    facts,
    candidates,
    history,
    values: plan.values,
    files: plan.files,
    goalAllowsDestructive: false,
    notes: plan.notes,
    instructions: plan.instructions,
  };
}

test.each(Object.keys(pages))("page %s renders, builds perception state and questions as recorded", async (name) => {
  const page = pages[name];
  const req = await perceptionRequestFor(page);
  const built = buildPerceptionRequest("jev-1.16.0", req);
  golden(render(page), name, "render");
  golden(toJson(built.state), name, "perception_state");
  golden(toJson(built.questions), name, "perception_questions");
});

test.each(Object.keys(pages))("the perceive request to Jev for page %s is byte for byte as recorded", async (name) => {
  vi.stubEnv("TYPESAFE_API_KEY", "test");
  vi.stubEnv("TYPESAFE_MODEL", undefined);
  const req = await perceptionRequestFor(pages[name]);
  let body = "";
  const policy = new JevPolicy({
    fetch: async (_url, init) => {
      body = init.body;
      return { status: 200, json: async () => ({}) };
    },
  });
  await expect(policy.perceive(req)).rejects.toThrow(PolicyError);
  golden(body, name, "body");
});

test("stage-1 zone routing request for dense page is as recorded", async () => {
  vi.stubEnv("TYPESAFE_API_KEY", "test");
  vi.stubEnv("TYPESAFE_MODEL", undefined);
  const page = pages.dense;
  const usable = buildAllUsableCandidates((page.actions ?? []) as Action[], plan.goal);
  const summaries = summarizeZones(usable);
  const built = buildZoneQuestions(plan.goal, { url: page.url, title: page.title }, summaries, "jev-1.16.0");
  golden(toJson(built.state), "zone_route", "state");
  golden(toJson(built.questions), "zone_route", "questions");
  let body = "";
  const policy = new JevPolicy({
    fetch: async (_url, init) => {
      body = init.body;
      return { status: 200, json: async () => ({}) };
    },
  });
  await expect(policy.scoreZones(plan.goal, { url: page.url, title: page.title }, summaries)).rejects.toThrow(
    PolicyError,
  );
  golden(body, "zone_route", "body");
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

test("plans and recent actions print as recorded", () => {
  const state = { plan, history, max_attempts: 3, page: pages.tricky };
  golden(describePlan(plan, { focus: ["form", "x"], skip: [] }), "describe_plan");
  golden(describePlan({ goal: "g", values: [] }, null), "describe_plan_goal_only");
  golden(describePlan(plan, { focus: [], skip: ["nav"], read: ["table", "list"] }), "describe_plan_read");
  golden(recentActions(state), "recent_actions");
  golden(recentActions({ ...state, history: [] }), "recent_actions_empty");
});
