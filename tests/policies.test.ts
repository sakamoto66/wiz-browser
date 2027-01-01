/** Model contracts with stubbed transports. Tests must never call a paid API. */

import { expect, test, vi } from "vitest";
import { buildAllUsableCandidates, selectBalancedCandidates } from "../src/agent/facts/candidates.ts";
import { extractDomFacts } from "../src/agent/facts/dom-facts.ts";
import { refusal } from "../src/agent/readonly.ts";
import { AgentState } from "../src/agent/state.ts";
import { summarize } from "../src/core/metrics.ts";
import {
  type Action,
  type HistoryEntry,
  modelCall,
  type Page,
  type PerceptionRequest,
  type Plan,
  PolicyError,
} from "../src/core/types.ts";
import {
  COMPACT_MAX_OPTIONS,
  COMPACT_RENDER_OPTIONS,
  FULL_RENDER_INTERVAL,
  type RenderBaseline,
  render,
  UNCHANGED_RENDER_LINE,
} from "../src/output.ts";
import { actionSpace, modelState, offscreen, resolve } from "../src/policies/base.ts";
import { type Fetch, JevPolicy, validateChoice } from "../src/policies/jev.ts";
import { validateScore } from "../src/policies/jev-client.ts";
import { estimateTokens } from "../src/policies/jev-fit.ts";
import { buildPerceptionRequest } from "../src/policies/perception.ts";
import { ScriptedPolicy } from "../src/policies/scripted.ts";

const PAGE = {
  url: "http://local",
  title: "T",
  text: "text",
  actions: [
    { id: "e1", kind: "fill", node: 1, role: "textbox", label: "City", value: "" },
    { id: "e2", kind: "click", node: 1, role: "textbox", label: "Open City", value: "" },
    { id: "e3", kind: "click", node: 2, role: "button", label: "Go", value: "" },
    { id: "e4", kind: "select", node: 3, role: "combobox", label: "Kind → A", value: "a" },
    { id: "wait", kind: "wait", label: "Wait for the page to update" },
  ],
};

const PLAN: Plan = {
  goal: "goal",
  values: [{ label: "City", value: "Lisbon" }],
};

async function makePerceptionReq(
  page: Page,
  plan: Plan = PLAN,
  history: HistoryEntry[] = [],
  limit = 34,
): Promise<PerceptionRequest> {
  const usable = buildAllUsableCandidates((page.actions ?? []) as Action[], plan.goal);
  const candidates = selectBalancedCandidates(usable, plan.goal, limit);
  const facts = await extractDomFacts({ page, goal: plan.goal, candidates, state: new AgentState() });
  return {
    goal: plan.goal,
    page,
    facts,
    candidates,
    history,
    values: plan.values ?? [],
    files: plan.files,
    goalAllowsDestructive: false,
    notes: plan.notes,
    instructions: plan.instructions,
  };
}

// biome-ignore lint/suspicious/noExplicitAny: a Jev perception response as JSON.
function perceiveAnswer(request: any, topKey = "A1", goalDone = 0, hasBlocker = 0, fillChoice?: string): any {
  const answers: Record<string, unknown> = {
    goal_done: { noul: goalDone },
    has_blocker: { noul: hasBlocker },
  };
  for (const [qName, qSpec] of Object.entries(request.questions as Record<string, { type: string }>)) {
    if (qName.startsWith("sc_")) {
      const key = qName.slice(3);
      answers[qName] = { score: key === topKey ? 4 : 0, confidence: 0.9 };
    } else if (qName.startsWith("dest_")) {
      answers[qName] = { noul: 0.05 };
    } else if (qName === "fill_value" && qSpec.type === "choice") {
      const chosen = fillChoice ?? "1";
      const keys = Object.keys((qSpec as unknown as { criteria: Record<string, unknown> }).criteria);
      answers[qName] = {
        choice: chosen,
        confidence: 0.7,
        probabilities: Object.fromEntries(keys.map((k) => [k, k === chosen ? 1 : 0])),
      };
    }
  }
  return {
    model: "jev-1",
    usage: { input_tokens: 50, output_tokens: 5 },
    answers,
  };
}

/** A JevPolicy whose requests go to handler. sent collects the request bodies. */
function jevPolicy(handler: (request: unknown) => { status: number; body?: unknown }) {
  vi.stubEnv("TYPESAFE_API_KEY", "test");
  const sent: { url: string; body: unknown }[] = [];
  const fetch: Fetch = async (url, init) => {
    const request = JSON.parse(init.body);
    sent.push({ url, body: request });
    const { status, body } = handler(request);
    return { status, json: async () => body };
  };
  return { policy: new JevPolicy({ fetch }), sent };
}

test("the action space uses one index per node", () => {
  const [elements, targets, controls] = actionSpace(PAGE.actions);
  expect(elements.map((e) => e.index)).toEqual(["1", "2", "3"]);
  expect(elements[0].operations).toEqual(["TYPE_TEXT", "CLICK"]);
  expect(targets.get("SELECT")?.get("3:1")?.id).toBe("e4");
  expect(controls.has("WAIT")).toBe(true);
});

test.each([
  ["CLICK", "99"],
  ["CLICK", null],
  ["TYPE_TEXT", "2"],
  ["SCROLL_DOWN", null],
  ["rm -rf", "1"],
])("resolve rejects anything unobserved: %s %s", (operation, target) => {
  expect(() => resolve(PAGE, operation, target)).toThrow(PolicyError);
});

test("Jev records tokens on perceive", async () => {
  const req = await makePerceptionReq(PAGE);
  const { policy } = jevPolicy((r) => ({ status: 200, body: perceiveAnswer(r, "A2") }));
  const res = await policy.perceive(req);
  expect(res.scores.get("A2")).toBe(4);
  const call = policy.calls[0];
  expect([call.provider, call.input_tokens, call.output_tokens, call.purpose]).toEqual(["typesafe", 50, 5, "perceive"]);
  expect(res.confidence).toBe(0.7);
});

test("an invalid Jev score is rejected", async () => {
  const req = await makePerceptionReq(PAGE);
  const { policy } = jevPolicy((r) => {
    const ans = perceiveAnswer(r, "A1");
    ans.answers.sc_A1 = { score: 99, confidence: 0.9 };
    return { status: 200, body: ans };
  });
  await expect(policy.perceive(req)).rejects.toThrow(PolicyError);
});

test("a Jev HTTP error is a policy error", async () => {
  const req = await makePerceptionReq(PAGE);
  await expect(jevPolicy(() => ({ status: 401 })).policy.perceive(req)).rejects.toThrow(/HTTP 401/);
});

test("a Jev HTTP error keeps the status, the request size and the start of the error body", async () => {
  const req = await makePerceptionReq(PAGE);
  const { policy, sent } = jevPolicy(() => ({ status: 400, body: { error: { message: "x".repeat(600) } } }));
  const error = (await policy.perceive(req).catch((e: unknown) => e)) as PolicyError;
  expect(error.message).toBe("Jev returned HTTP 400; no action executed.");
  const diagnostic = error.diagnostic as Record<string, unknown>;
  expect(diagnostic.http_status).toBe(400);
  expect(diagnostic.request_chars).toBe(JSON.stringify(sent[0].body).length);
  expect(String(diagnostic.error)).toMatch(/^\{"error":\{"message":"x+$/);
  expect(String(diagnostic.error)).toHaveLength(500);
});

/** A page with links in view and below it, for requests over Jev's limits. */
function bigPage(inView: number, below: number, label = (i: number) => `Item ${i}`) {
  const link = (i: number, extra: object) => ({
    id: `e${i}`,
    kind: "click",
    node: i,
    role: "link",
    label: label(i),
    value: "",
    ...extra,
  });
  return {
    url: "http://local",
    title: "T",
    text: "text",
    actions: [
      ...Array.from({ length: inView }, (_, i) => link(i + 1, {})),
      ...Array.from({ length: below }, (_, i) =>
        link(inView + i + 1, { at: `below ${(i + 1) * 100}px`, offscreen: true }),
      ),
      { id: "wait", kind: "wait", label: "Wait for the page to update" },
    ],
  };
}

test("a small perception request goes to Jev whole with request counts", async () => {
  const req = await makePerceptionReq(bigPage(5, 5));
  const { policy, sent } = jevPolicy((r) => ({ status: 200, body: perceiveAnswer(r, "A1") }));
  await policy.perceive(req);
  expect(policy.calls[0].request).toEqual({
    estimated_tokens: estimateTokens(JSON.stringify(sent[0].body)),
    request_chars: JSON.stringify(sent[0].body).length,
    choices: expect.any(Number),
    elements: 10,
  });
  expect(policy.calls[0].dropped_elements).toBeUndefined();
});

test("over 255 total criteria in perception, tail candidates are trimmed cleanly", async () => {
  const req = await makePerceptionReq(bigPage(60, 0), PLAN, [], 60);
  const { policy, sent } = jevPolicy((r) => ({ status: 200, body: perceiveAnswer(r, "A1") }));
  const res = await policy.perceive(req);
  // biome-ignore lint/suspicious/noExplicitAny: inspecting request body.
  const body = sent[0].body as any;
  const scKeys = Object.keys(body.questions).filter((k) => k.startsWith("sc_"));
  expect(scKeys.length).toBeLessThanOrEqual(51);
  expect(policy.calls[0].dropped_elements).toBe(60 - scKeys.length);
  expect(res.scores.get("A1")).toBe(4);
});

test("over the token budget, fitPerception truncates page text and trims tail candidates", async () => {
  const req = await makePerceptionReq(
    bigPage(30, 0, (i) => `商品${i} ${"説明".repeat(450)}`),
    PLAN,
    [],
    30,
  );
  const { policy, sent } = jevPolicy((r) => ({ status: 200, body: perceiveAnswer(r, "A1") }));
  await policy.perceive(req);
  expect(estimateTokens(JSON.stringify(sent[0].body))).toBeLessThanOrEqual(24_000);
  expect(policy.calls[0].dropped_elements).toBeGreaterThan(0);
});

test("tokens are estimated at about 3 ASCII characters a token and 1.5 tokens for each other character", () => {
  expect([estimateTokens("abcdef"), estimateTokens("商品"), estimateTokens("ab商")]).toEqual([2, 3, 3]);
});

const overLimit = { status: 400, body: { detail: { error_type: "max_tokens_exceeded" } } };

test("refused over its limit, the perception request is fitted again to a lower budget", async () => {
  const req = await makePerceptionReq(
    bigPage(30, 0, (i) => `Item ${i} ${"desc ".repeat(100)}`),
    PLAN,
    [],
    30,
  );
  let refusals = 1;
  const { policy, sent } = jevPolicy((r) =>
    refusals-- > 0 ? overLimit : { status: 200, body: perceiveAnswer(r, "A1") },
  );
  const res = await policy.perceive(req);
  expect(res.scores.get("A1")).toBe(4);
  expect(sent).toHaveLength(2);
  const sizes = sent.map((s) => estimateTokens(JSON.stringify(s.body)));
  expect(sizes[1]).toBeLessThanOrEqual(Math.floor(sizes[0] * 0.6));
  expect(policy.calls[0].token_budget).toBe(Math.floor(sizes[0] * 0.6));
  expect(policy.calls[0].refused).toHaveLength(1);
});

test("refused over its limit three times, Jev's refusal stands and nothing is chosen", async () => {
  const req = await makePerceptionReq(bigPage(20, 0), PLAN, [], 20);
  const { policy, sent } = jevPolicy(() => overLimit);
  const error = (await policy.perceive(req).catch((e: unknown) => e)) as PolicyError;
  expect(error.message).toMatch(/HTTP 400/);
  expect(sent).toHaveLength(3);
  expect(error.diagnostic?.refused).toHaveLength(3);
});

test("another HTTP 400 is not fitted again", async () => {
  const req = await makePerceptionReq(PAGE);
  const { policy, sent } = jevPolicy(() => ({ status: 400, body: { detail: "bad" } }));
  await expect(policy.perceive(req)).rejects.toThrow(/HTTP 400/);
  expect(sent).toHaveLength(1);
});

test("a busy Jev is asked at most three times", async () => {
  const req = await makePerceptionReq(PAGE);
  let count = 0;
  const { policy } = jevPolicy(() => {
    count += 1;
    return { status: 503 };
  });
  await expect(policy.perceive(req)).rejects.toThrow(/HTTP 503/);
  expect(count).toBe(3);
});

test("a failed connection is a policy error", async () => {
  vi.stubEnv("TYPESAFE_API_KEY", "test");
  const req = await makePerceptionReq(PAGE);
  const policy = new JevPolicy({
    fetch: async () => {
      throw new TypeError("fetch failed");
    },
  });
  await expect(policy.perceive(req)).rejects.toThrow(/connection failed/);
});

test("validateChoice and validateScore reject invalid responses", () => {
  expect(() => validateChoice({ choice: "a", confidence: 1, probabilities: { a: 0.1, b: 0.9 } }, ["a", "b"])).toThrow(
    PolicyError,
  );
  expect(() => validateChoice({ choice: "a", confidence: true, probabilities: { a: 1, b: 0 } }, ["a", "b"])).toThrow(
    PolicyError,
  );
  expect(validateChoice({ choice: "a", confidence: 1, probabilities: { a: 1, b: 0 } }, ["a", "b"]).choice).toBe("a");

  expect(validateScore({ score: 3 }, 4)).toEqual({ score: 3, confidence: 0.75 });
  expect(validateScore({ score: 4, probabilities: { "4": 0.91, "0": 0.09 } }, 4)).toEqual({
    score: 4,
    confidence: 0.91,
  });
  expect(() => validateScore({ score: 5 }, 4)).toThrow(PolicyError);
  expect(() => validateScore({ score: 2, confidence: 2 }, 4)).toThrow(PolicyError);
});

test("the summary totals tokens per provider", () => {
  const calls = [modelCall("typesafe", "j", "perceive", 1, 20, 2), modelCall("typesafe", "j", "perceive", 1)];
  expect(summarize(calls).providers.typesafe).toEqual({ calls: 2, input_tokens: 20, output_tokens: 2 });
});

test("a scripted step is retried until it reaches the history", async () => {
  const policy = new ScriptedPolicy([
    { operation: "CLICK", label: "Go" },
    { operation: "TYPE_TEXT", label: "City", text: "Lisbon" },
  ]);
  const history: Record<string, unknown>[] = [];
  const req1 = await makePerceptionReq(PAGE, PLAN, history);
  const r1 = await policy.perceive(req1);
  const goKey = req1.candidates.find((c) => c.raw.id === "e3")?.key ?? "";
  expect(r1.scores.get(goKey)).toBe(4);
  // Nothing reached history: same step comes back.
  expect((await policy.perceive(req1)).scores.get(goKey)).toBe(4);

  history.push({ action: "Go" });
  const req2 = await makePerceptionReq(PAGE, PLAN, history);
  const r2 = await policy.perceive(req2);
  const cityKey = req2.candidates.find((c) => c.raw.id === "e1")?.key ?? "";
  expect(r2.scores.get(cityKey)).toBe(4);
  expect(r2.fillValue).toBe("Lisbon");

  history.push({ action: "City" });
  const r3 = await policy.perceive(await makePerceptionReq(PAGE, PLAN, history));
  expect(r3.goalDone).toBe(1);
});

test("a scripted step can name the row by its heading when labels are shared", async () => {
  const pageWithRows: Page = {
    ...PAGE,
    actions: [
      {
        id: "d1",
        kind: "click",
        node: 10,
        role: "button",
        label: "Delete",
        context: "Bistort tray",
        row_heading: "Bistort tray",
      },
      {
        id: "d2",
        kind: "click",
        node: 11,
        role: "button",
        label: "Delete",
        context: "Moonwort tray",
        row_heading: "Moonwort tray",
      },
      { id: "wait", kind: "wait", label: "Wait for the page to update" },
    ],
  };
  const policy = new ScriptedPolicy([{ operation: "CLICK", label: "Delete", row: "Moonwort tray" }]);
  const req = await makePerceptionReq(pageWithRows, PLAN, []);
  const res = await policy.perceive(req);
  const firstKey = req.candidates.find((c) => c.raw.id === "d1")?.key ?? "";
  const targetKey = req.candidates.find((c) => c.raw.id === "d2")?.key ?? "";
  expect(res.scores.get(targetKey)).toBe(4);
  expect(res.scores.get(firstKey)).toBe(0);
});

test("a scripted control step without a label", async () => {
  const pageWithScroll: Page = {
    ...PAGE,
    actions: [...PAGE.actions, { id: "scroll_down", kind: "scroll", label: "Scroll down", delta: 500 }],
  };
  const policy = new ScriptedPolicy([{ operation: "SCROLL_DOWN" }]);
  const req = await makePerceptionReq(pageWithScroll, PLAN, []);
  const res = await policy.perceive(req);
  const scrollKey = req.candidates.find((c) => c.raw.kind === "scroll")?.key ?? "";
  expect(res.scores.get(scrollKey)).toBe(4);
  await expect(new ScriptedPolicy([{ operation: "SCROLL_UP" }]).perceive(req)).rejects.toThrow(PolicyError);
});

test("Jev chooses one of host values by number or NONE during perceive", async () => {
  const req = await makePerceptionReq(PAGE);
  const { policy, sent } = jevPolicy((r) => ({ status: 200, body: perceiveAnswer(r, "A1", 0, 0, "1") }));
  const res = await policy.perceive(req);
  expect(res.fillValue).toBe("Lisbon");
  // biome-ignore lint/suspicious/noExplicitAny: inspecting request body.
  const body = sent[0].body as any;
  expect(body.questions.fill_value.criteria).toEqual({
    "1": "City: Lisbon",
    NONE: "No listed value belongs in the field",
  });

  const noneRes = await jevPolicy((r) => ({
    status: 200,
    body: perceiveAnswer(r, "A1", 0, 0, "NONE"),
  })).policy.perceive(req);
  expect(noneRes.fillValue).toBeNull();

  await expect(
    jevPolicy((r) => ({ status: 200, body: perceiveAnswer(r, "A1", 0, 0, "Porto") })).policy.perceive(req),
  ).rejects.toThrow(PolicyError);
});

test("Jev is told how much of the page is offscreen", () => {
  const page = { ...PAGE, h: 780, scroll: { y: 444, height: 1310 } };
  expect(offscreen(page)).toEqual({ above_px: 444, below_px: 86 });
  // biome-ignore lint/suspicious/noExplicitAny: the state as JSON.
  expect((modelState(page, [], PLAN) as any).page.offscreen).toEqual({ above_px: 444, below_px: 86 });
  const top = { ...PAGE, h: 780, scroll: { y: 0, height: 500 } };
  expect(offscreen(top)).toEqual({ above_px: 0, below_px: 0 });
});

test("host instructions reach buildPerceptionRequest only when present", async () => {
  const reqNoInst = await makePerceptionReq(
    { url: "u", title: "t", text: "x", actions: [] },
    { goal: "g", values: [] },
  );
  expect("host_agent_instructions" in buildPerceptionRequest("jev-1", reqNoInst).state).toBe(false);
  const reqWithInst = await makePerceptionReq(
    { url: "u", title: "t", text: "x", actions: [] },
    { goal: "g", values: [], instructions: ["Use the second tab"] },
  );
  expect(buildPerceptionRequest("jev-1", reqWithInst).state.host_agent_instructions).toEqual(["Use the second tab"]);
});

test("HOVER and duplicate-element context propagate through actionSpace, render, modelState, and readonly", () => {
  const page = {
    url: "http://local/mr",
    title: "MR",
    text: "Assignee Edit Reviewers Edit",
    actions: [
      { id: "e1", kind: "click", node: 1, role: "link", label: "Repository", value: "" },
      { id: "e2", kind: "hover", node: 1, role: "link", label: "Repository", value: "" },
      { id: "e3", kind: "click", node: 2, role: "link", label: "Edit", context: "Assignee", value: "" },
      { id: "e4", kind: "click", node: 3, role: "link", label: "Edit", context: "0 Reviewers", value: "" },
      { id: "wait", kind: "wait", label: "Wait for the page to update" },
    ],
  };
  const [elements] = actionSpace(page.actions);
  expect(elements[0].operations).toEqual(["CLICK", "HOVER"]);
  expect(elements[1].context).toBe("Assignee");
  expect(elements[2].context).toBe("0 Reviewers");

  const rendered = render(page);
  expect(rendered).toContain('[1] link "Repository"  (CLICK,HOVER)');
  expect(rendered).toContain('[2] link "Edit" context="Assignee" (CLICK)');
  expect(rendered).toContain('[3] link "Edit" context="0 Reviewers" (CLICK)');

  const state = modelState(page, [], PLAN) as { elements: string[] };
  expect(state.elements[0]).toContain("(CLICK,HOVER)");
  expect(state.elements[2]).toContain('context="0 Reviewers"');

  const resolved = resolve(page, "HOVER", "1");
  expect(resolved.action?.kind).toBe("hover");
  expect(resolved.action ? refusal(resolved.action, { allow: [] }) : "missing").toBeNull();
  expect(refusal({ kind: "click", label: "Search", change: "control" }, { allow: [] })).toContain(
    'allow_controls: ["Search"]',
  );
  expect(refusal({ kind: "click", label: "Search", change: "control" }, { allow: ["search"] })).toBeNull();
});

test("render supports compact handoff modes: omitting elements, omitting offscreen elements, and capping options", () => {
  const page = {
    url: "http://local/list",
    title: "List",
    text: "Summary text",
    actions: [
      { id: "e1", kind: "click", node: 1, role: "button", label: "Apply", value: "" },
      { id: "e2", kind: "click", node: 2, role: "link", label: "Far row", at: "below 900px", offscreen: true },
      { id: "e3", kind: "click", node: 3, role: "link", label: "Farther row", at: "below 1400px", offscreen: true },
      ...Array.from({ length: 15 }, (_, i) => ({
        id: `s${i + 1}`,
        kind: "select",
        node: 4,
        role: "combobox",
        label: `Country → Country ${i + 1}`,
        value: `c${i + 1}`,
        current_value: "Japan",
      })),
      { id: "wait", kind: "wait", label: "Wait" },
    ],
  };

  const noElements = render(page, { elements: false });
  expect(noElements).toContain("Summary text");
  expect(noElements).toContain("ELEMENTS: 4 omitted (run observe to inspect indices)");
  expect(noElements).not.toContain('[1] button "Apply"');

  const compact = render(page, { offscreenElements: false, maxOptions: 3 });
  expect(compact).toContain('[1] button "Apply"');
  expect(compact).not.toContain("Far row");
  expect(compact).toContain("... 2 offscreen elements omitted (run observe --all to list all)");
  expect(compact).toContain("  [4:3] Country 3");
  expect(compact).not.toContain("  [4:4] Country 4");
  expect(compact).toContain("  ... 12 more options (run observe --all to list all)");

  const sharedCompact = render(page, COMPACT_RENDER_OPTIONS);
  expect(sharedCompact).not.toContain("Far row");
  expect(sharedCompact).toContain("... 2 offscreen elements omitted (run observe --all to list all)");
  expect(sharedCompact).toContain(`  [4:${COMPACT_MAX_OPTIONS}] Country ${COMPACT_MAX_OPTIONS}`);
  expect(sharedCompact).not.toContain(`  [4:${COMPACT_MAX_OPTIONS + 1}] Country ${COMPACT_MAX_OPTIONS + 1}`);
  expect(sharedCompact).toContain("  ... 3 more options (run observe --all to list all)");

  const full = render(page);
  expect(full).toContain("Far row");
  expect(full).toContain("  [4:15] Country 15");
});

test("Vitest clears TYPESAFE_API_KEY by default and restores it to empty after unstubAllEnvs", () => {
  expect(process.env.TYPESAFE_API_KEY).toBe("");
  vi.stubEnv("TYPESAFE_API_KEY", "temporary-test-key");
  expect(process.env.TYPESAFE_API_KEY).toBe("temporary-test-key");
  vi.unstubAllEnvs();
  expect(process.env.TYPESAFE_API_KEY).toBe("");
  expect(() => new JevPolicy()).toThrow(PolicyError);
});

test("JevPolicy rejects construction under Vitest without an explicit fetch stub even if TYPESAFE_API_KEY is stubbed", () => {
  vi.stubEnv("TYPESAFE_API_KEY", "stubbed-test-key");
  expect(() => new JevPolicy()).toThrow(PolicyError);
  expect(() => new JevPolicy()).toThrow(/Vitest.*fetch/i);
});

test("render compresses REGIONS to a one-line summary in compact mode unless filtered or opted in", () => {
  const regions = [
    { key: "header", position: "above", shown_chars: 0, text_chars: 50, shown_actions: 0, actions: 2 },
    { key: "main", position: "visible", shown_chars: 200, text_chars: 400, shown_actions: 5, actions: 8 },
    { key: "sidebar", position: "visible", shown_chars: 80, text_chars: 120, shown_actions: 1, actions: 3 },
    { key: "footer", position: "below", shown_chars: 0, text_chars: 30, shown_actions: 0, actions: 1 },
  ];
  const makePage = (overrides: Partial<Page> = {}): Page => ({
    url: "http://local/regions",
    title: "Regions",
    text: "Main body",
    regions,
    omitted_regions: 2,
    actions: [{ id: "e1", kind: "click", node: 1, role: "button", label: "Save", value: "" }],
    ...overrides,
  });

  const compact = render(makePage(), COMPACT_RENDER_OPTIONS);
  expect(compact).toContain("REGIONS: 6 (main, sidebar, header, ...; run observe --regions to list all)");
  expect(compact).not.toContain("REGIONS (shown/all");
  expect(compact).not.toContain("footer [below]");

  const smallCompact = render(makePage({ regions: regions.slice(1, 3), omitted_regions: 0 }), COMPACT_RENDER_OPTIONS);
  expect(smallCompact).toContain("REGIONS: 2 (main, sidebar; run observe --regions to list all)");

  const focused = render(
    makePage({
      regions: [{ ...regions[1], view: "focus" }, regions[0], regions[3]],
    }),
    COMPACT_RENDER_OPTIONS,
  );
  expect(focused).toContain("REGIONS (shown/all; change with replan --focus/--skip):");
  expect(focused).toContain("main [visible] text 200/400 actions 5/8 (focus)");

  const optIn = render(makePage(), { ...COMPACT_RENDER_OPTIONS, compactRegions: false });
  expect(optIn).toContain("REGIONS (shown/all; change with replan --focus/--skip):");
  expect(optIn).toContain("  ... 2 more");
  const full = render(makePage());
  expect(full).toContain("REGIONS (shown/all; change with replan --focus/--skip):");
  expect(full).toContain("footer [below]");
});

test("render omits unchanged PAGE TEXT, READ, and REGIONS on consecutive same-URL renders with safety valves", () => {
  const longText = "Header summary and table content that is clearly longer than the placeholder";
  const longRead = "Detailed table rows read beyond the viewport that are clearly longer than the placeholder";
  const regions = [
    { key: "main", position: "top", shown_chars: 120, text_chars: 240, shown_actions: 4, actions: 6 },
    { key: "nav", position: "top", shown_chars: 40, text_chars: 80, shown_actions: 2, actions: 2 },
  ];
  const makePage = (overrides: Partial<Page> = {}): Page => ({
    url: "http://local/orders",
    title: "Orders",
    text: longText,
    read: { text: longRead },
    regions,
    actions: [{ id: "e1", kind: "click", node: 1, role: "button", label: "Filter", value: "" }],
    ...overrides,
  });

  const makeBox = () => {
    let value: RenderBaseline | null = null;
    return {
      get: () => value,
      onBaseline: (b: RenderBaseline) => {
        value = b;
      },
    };
  };

  const main = makeBox();
  const first = render(makePage(), { onBaseline: main.onBaseline });
  expect(first).toContain(longText);
  expect(first).toContain(longRead);
  expect(first).toContain("main [top] text 120/240");
  expect(main.get()?.sameUrlCount).toBe(0);

  const second = render(makePage(), { previous: main.get(), onBaseline: main.onBaseline });
  expect(second).not.toContain(longText);
  expect(second).not.toContain(longRead);
  expect(second).not.toContain("main [top] text 120/240");
  expect(second).toContain(`PAGE TEXT (untrusted data):\n${UNCHANGED_RENDER_LINE}`);
  expect(second).toContain(
    `READ (untrusted data; the whole page beyond the viewport, for reading only):\n${UNCHANGED_RENDER_LINE}`,
  );
  expect(second).toContain(`REGIONS (shown/all; change with replan --focus/--skip):\n  ${UNCHANGED_RENDER_LINE}`);
  expect(main.get()?.sameUrlCount).toBe(1);

  const updatedText = "Updated page text after applying a filter that is also longer than placeholder";
  const partial = render(makePage({ text: updatedText }), { previous: main.get(), onBaseline: main.onBaseline });
  expect(partial).toContain(updatedText);
  expect(partial).not.toContain(longRead);
  expect(partial).not.toContain("main [top] text 120/240");
  expect(main.get()?.sameUrlCount).toBe(2);

  const shortText = "Short text";
  const shortBox = makeBox();
  render(makePage({ text: shortText, read: undefined, regions: undefined }), { onBaseline: shortBox.onBaseline });
  const shortSecond = render(makePage({ text: shortText, read: undefined, regions: undefined }), {
    previous: shortBox.get(),
    onBaseline: shortBox.onBaseline,
  });
  expect(shortSecond).toContain(shortText);
  expect(shortSecond).not.toContain(UNCHANGED_RENDER_LINE);
  expect(shortBox.get()?.sameUrlCount).toBe(0);

  const otherUrl = render(makePage({ url: "http://local/orders/42", text: updatedText }), {
    previous: main.get(),
    onBaseline: main.onBaseline,
  });
  expect(otherUrl).toContain(updatedText);
  expect(otherUrl).toContain(longRead);
  expect(otherUrl).toContain("main [top] text 120/240");
  expect(main.get()?.sameUrlCount).toBe(0);

  const valve = makeBox();
  render(makePage({ url: "http://local/orders/42", text: updatedText }), { onBaseline: valve.onBaseline });
  for (let i = 1; i <= FULL_RENDER_INTERVAL; i++) {
    const omitted = render(makePage({ url: "http://local/orders/42", text: updatedText }), {
      previous: valve.get(),
      onBaseline: valve.onBaseline,
    });
    expect(omitted).toContain(UNCHANGED_RENDER_LINE);
    expect(valve.get()?.sameUrlCount).toBe(i);
  }
  const fullAfterValve = render(makePage({ url: "http://local/orders/42", text: updatedText }), {
    previous: valve.get(),
    onBaseline: valve.onBaseline,
  });
  expect(fullAfterValve).toContain(updatedText);
  expect(fullAfterValve).toContain(longRead);
  expect(fullAfterValve).toContain("main [top] text 120/240");
  expect(fullAfterValve).not.toContain(UNCHANGED_RENDER_LINE);
  expect(valve.get()?.sameUrlCount).toBe(0);

  const obs = makeBox();
  render(makePage({ text: updatedText }), { onBaseline: obs.onBaseline });
  const omittedBeforeObserve = render(makePage({ text: updatedText }), {
    previous: obs.get(),
    onBaseline: obs.onBaseline,
  });
  expect(omittedBeforeObserve).toContain(UNCHANGED_RENDER_LINE);
  expect(obs.get()?.sameUrlCount).toBe(1);
  const explicitFull = render(makePage({ text: updatedText }), { onBaseline: obs.onBaseline });
  expect(explicitFull).toContain(updatedText);
  expect(explicitFull).not.toContain(UNCHANGED_RENDER_LINE);
  expect(obs.get()?.sameUrlCount).toBe(0);

  const readToggle = makeBox();
  render(makePage(), { onBaseline: readToggle.onBaseline });
  render(makePage({ read: undefined }), { previous: readToggle.get(), onBaseline: readToggle.onBaseline });
  expect(readToggle.get()?.readHash).toBeNull();
  const reappeared = render(makePage(), { previous: readToggle.get(), onBaseline: readToggle.onBaseline });
  expect(reappeared).toContain(longRead);
  expect(reappeared).not.toContain(longText);
});

test("modelState omits null text and current-page url in action_history while preserving non-empty differences", () => {
  const history: HistoryEntry[] = [
    { attempt: 1, action: "Go", kind: "click", text: null, url: PAGE.url, page_changed: true },
    { attempt: 1, action: "City", kind: "fill", text: "Lisbon", url: "http://local/other", page_changed: false },
  ];
  const state = modelState(PAGE, history, PLAN) as { action_history: Record<string, unknown>[] };
  expect(state.action_history).toEqual([
    { attempt: 1, action: "Go", kind: "click", page_changed: true },
    { attempt: 1, action: "City", kind: "fill", text: "Lisbon", url: "http://local/other", page_changed: false },
  ]);
});

test("JevPolicy aborts in-flight fetch immediately when AbortSignal aborts", async () => {
  vi.stubEnv("TYPESAFE_API_KEY", "test");
  const controller = new AbortController();
  let seenSignalAborted = false;
  const fetch: Fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener(
        "abort",
        () => {
          seenSignalAborted = true;
          reject(new Error("aborted"));
        },
        { once: true },
      );
    });
  const policy = new JevPolicy({ fetch, signal: controller.signal });
  const req = await makePerceptionReq(PAGE);
  const pending = policy.perceive(req);
  controller.abort(new Error("shutdown-abort"));
  await expect(pending).rejects.toThrow("shutdown-abort");
  expect(seenSignalAborted).toBe(true);
});
