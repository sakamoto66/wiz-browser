/** Stage 2 of docs/design/completion-contract.md: one completion exit (`complete`), obligations 1/2/3/5/6. */

import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { Attempt } from "../src/agent/attempt.ts";
import { complete } from "../src/agent/completion.ts";
import * as agent from "../src/agent/index.ts";
import { type Actor, CHECK_FAILED, ESCALATE, NEEDS_HUMAN, UNCERTAIN } from "../src/agent/outcomes.ts";
import { runPrePerceptionScans } from "../src/agent/scans.ts";
import { AgentState } from "../src/agent/state.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Page, Plan, Policy } from "../src/core/types.ts";
import { saveCoverage } from "../src/scans/coverage.ts";
import { tmpPath } from "./helpers.ts";

function stubPolicy(over: Partial<Policy> = {}): Policy {
  return {
    name: "stub",
    calls: [],
    config: () => ({}),
    perceive: async () => ({
      goalDone: 0.99,
      hasBlocker: 0,
      scores: new Map(),
      destructive: new Map(),
      fillValue: null,
      confidence: 0.95,
    }),
    ...over,
  };
}

const stubBrowser: Actor = {
  observe: async (): Promise<Page> => ({
    url: "https://shop.test/order",
    title: "Order",
    text: "Thanks here",
    actions: [],
  }),
  fresh: async () => true,
  act: async () => {},
};

function makeRun(plan: Plan, pageText = "Thanks here") {
  const recorder = new Recorder(join(tmpPath(), "completion.jsonl"));
  const page: Page = { url: "https://shop.test/order", title: "Order", text: pageText, actions: [] };
  const run = new Attempt({
    browser: stubBrowser,
    policy: stubPolicy(),
    plan,
    recorder,
    history: [],
    onChange: () => {},
    page,
    decisions: 0,
    started: performance.now(),
  });
  return { run, state: new AgentState(), recorder };
}

const claim = (run: Attempt, state: AgentState, extra: object = {}) =>
  complete({ run, state, options: {}, detail: "claimed done", ...extra });

describe("complete(): obligation 3, remaining steps", () => {
  test("a claim does not finish while the cursor step is an action that has not run (B5)", async () => {
    const { run, state, recorder } = makeRun({
      goal: "Buy and schedule",
      values: [],
      steps: [{ what: 'Click "Schedule"', actor: "agent", action: "click", target: "Schedule" }],
    });
    const first = await claim(run, state);
    expect(first.done).toBeUndefined();
    expect(first.retry).toBe(true);
    const second = await claim(run, state, { verifyRejections: first.verifyRejections });
    expect(second.retry).toBe(true);
    const third = await claim(run, state, { verifyRejections: second.verifyRejections });
    recorder.close();
    expect(third.done?.outcome).toBe(CHECK_FAILED);
    expect(third.done?.detail).toContain("Premature completion rejected");
  });

  test("a cursor action step already handed to Jev (jev_fallback trace) does not block completion", async () => {
    const { run, state, recorder } = makeRun({
      goal: "Buy",
      values: [],
      steps: [{ what: 'Click "Buy"', actor: "agent", action: "click", target: "Buy" }],
    });
    run.stepTraces.push({ index: 0, what: 'Click "Buy"', mode: "jev_fallback" });
    const out = await claim(run, state);
    recorder.close();
    expect(out.done?.outcome).toBe(agent.GOAL_REPORTED);
  });

  test("a prose step before a checkpoint advances the cursor instead of failing the claim", async () => {
    const { run, state, recorder } = makeRun({
      goal: "Check ready",
      values: [],
      steps: [
        { what: "Look at the page", actor: "agent" },
        { what: "Confirm ready", actor: "agent", action: "checkpoint", expect: ["text:Thanks"] },
      ],
    });
    const out = await claim(run, state);
    recorder.close();
    expect(out.done).toBeUndefined();
    expect(out.retry).toBe(true);
    expect(run.plan.step_cursor).toBe(1);
  });
});

describe("complete(): obligations 1 and 2", () => {
  test("a pending human step ends the claim as needs_human, from any claimer", async () => {
    const { run, state, recorder } = makeRun({
      goal: "Pay",
      values: [],
      steps: [{ what: "Enter the card", actor: "human" }],
    });
    const out = await claim(run, state);
    recorder.close();
    expect(out.done?.outcome).toBe(NEEDS_HUMAN);
    expect(out.done?.detail).toContain("Enter the card");
  });

  test("an uncertain attempt for this attempt wins over everything and reports uncertain", async () => {
    const { run, state, recorder } = makeRun({
      goal: "Pay",
      values: [],
      attempt: 2,
      uncertain_attempt: 2,
      steps: [{ what: "Enter the card", actor: "human" }],
    });
    const out = await claim(run, state);
    recorder.close();
    expect(out.done?.outcome).toBe(UNCERTAIN);
  });

  test("an uncertain mark from an earlier attempt (a restart) does not block completion", async () => {
    const { run, state, recorder } = makeRun({
      goal: "Pay",
      values: [],
      attempt: 2,
      uncertain_attempt: 1,
    });
    const out = await claim(run, state);
    recorder.close();
    expect(out.done?.outcome).toBe(agent.GOAL_REPORTED);
  });
});

describe("complete(): obligation 5, a list that had to be read whole", () => {
  const incomplete = { complete: false, reasons: ["pager_unrecognized" as const], pages: 1, rows: 3 };

  test("saved requires_all coverage that is incomplete escalates instead of done", async () => {
    const plan: Plan = { goal: "Choose the cheapest plan", values: [] };
    saveCoverage(plan, "https://shop.test/order", plan.goal, incomplete, true);
    const { run, state, recorder } = makeRun(plan);
    const out = await claim(run, state);
    recorder.close();
    expect(out.done?.outcome).toBe(ESCALATE);
    expect(out.done?.detail).toContain("pager_unrecognized");
  });

  test("saved requires_all coverage that is complete lets the claim finish", async () => {
    const plan: Plan = { goal: "Choose the cheapest plan", values: [] };
    saveCoverage(plan, "https://shop.test/order", plan.goal, { complete: true, reasons: [], pages: 1, rows: 3 }, true);
    const { run, state, recorder } = makeRun(plan);
    const out = await claim(run, state);
    recorder.close();
    expect(out.done?.outcome).toBe(agent.GOAL_REPORTED);
  });

  test("an incomplete read-only list (no requires_all) still finishes, keeping list.complete false", async () => {
    const plan: Plan = { goal: "List the plans", values: [] };
    saveCoverage(plan, "https://shop.test/order", plan.goal, incomplete);
    const { run, state, recorder } = makeRun(plan);
    const list = {
      complete: false,
      pages: 1,
      count: 3,
      items: ["A", "B", "C"],
      reasons: ["pager_unrecognized"],
      featured_rows: 0,
      failed_details: [],
    };
    const out = await claim(run, state, { extra: { list } });
    recorder.close();
    expect(out.done?.outcome).toBe(agent.GOAL_REPORTED);
    expect(out.done?.list).toEqual(list);
  });
});

describe("complete(): obligation 6, final checkpoints", () => {
  test("an unmet warn checkpoint ends check_failed, not done", async () => {
    const { run, state, recorder } = makeRun({
      goal: "Order",
      values: [],
      checkpoints: [{ expect: ["text:Order number"], on_fail: "warn", reason: "No order number" }],
    });
    const out = await claim(run, state);
    recorder.close();
    expect(out.done?.outcome).toBe(CHECK_FAILED);
    expect(out.done?.detail).toContain("No order number");
  });
});

describe("completion through the loop", () => {
  test("Stop when … is a claim: the remaining Playbook step runs before done (B5)", async () => {
    const clicked: string[] = [];
    const browser: Actor = {
      observe: async (): Promise<Page> => ({
        url: "https://shop.test/order",
        title: "Order",
        h: 800,
        scroll: { y: 0, height: 800 },
        text: "Thanks",
        actions: [
          { id: "e0", node: 1, role: "button", kind: "click", label: "Buy" },
          { id: "e1", node: 2, role: "button", kind: "click", label: "Schedule delivery" },
        ],
      }),
      fresh: async () => true,
      act: async (a) => {
        clicked.push(String(a.label));
      },
    };
    const recorder = new Recorder(join(tmpPath(), "completion-b5.jsonl"));
    try {
      const res = await agent.runAgent(
        browser,
        stubPolicy(),
        {
          goal: "Buy the item and schedule it. Stop when Thanks is shown",
          values: [],
          steps: [
            { what: 'Click "Buy"', actor: "agent", action: "click", target: "Buy" },
            { what: 'Click "Schedule delivery"', actor: "agent", action: "click", target: "Schedule delivery" },
          ],
        },
        recorder,
      );
      expect(res.outcome).toBe(agent.GOAL_REPORTED);
      expect(clicked).toEqual(["Buy", "Schedule delivery"]);
    } finally {
      recorder.close();
    }
  });

  test("an incomplete lowest-price scan escalates at the scan instead of returning to the loop", async () => {
    const clicks: string[] = [];
    const pager = {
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
    const rows = [30, 20, 10].map((price, i) => ({
      key: `k${i}`,
      name: `Plan${i}`,
      text: `Plan${i} $${price}`,
      price,
      storageGb: null,
      buttonText: `Choose Plan${i}`,
      pageUrl: "https://plans.test/list",
      scrollY: 0,
      inFeatured: false,
    }));
    const browser: Actor = {
      observe: async (): Promise<Page> => ({
        url: "https://plans.test/list",
        title: "Plans",
        text: "Plans",
        scroll: { y: 0, height: 600 },
        h: 600,
        actions: rows.map((r, i) => ({ id: `c${i}`, kind: "click", node: i + 1, label: r.buttonText })),
      }),
      fresh: async () => true,
      act: async (a) => {
        if (a.kind === "click") clicks.push(String(a.label));
      },
      evaluate: async (js: string) => {
        if (js.includes("__pagerFacts")) return pager;
        if (js.includes("__resetInnerScroll")) return { found: false, atTop: true };
        if (js.includes("parseRow")) return { rows, leftOut: false, scrollY: 0, scrollHeight: 600, innerHeight: 600 };
        if (js.includes("nodes.get")) return false;
        if (js.includes("hasVirtualBox")) return { count: 3, hasPrices: true, hasStorage: false, hasVirtualBox: false };
        return { h: 600, rows: 3 };
      },
    };
    const recorder = new Recorder(join(tmpPath(), "completion-scan.jsonl"));
    const plan: Plan = { goal: "Choose the cheapest plan", values: [] };
    const run = new Attempt({
      browser,
      policy: stubPolicy(),
      plan,
      recorder,
      history: [],
      onChange: () => {},
      page: { url: "https://plans.test/list", title: "Plans", text: "Plans", actions: [] },
      decisions: 0,
      started: performance.now(),
    });
    const state = new AgentState();
    state.scanMode = "lowest_price";
    try {
      const out = await runPrePerceptionScans(run, state, 1, {}, null);
      expect(out).not.toBeNull();
      if (out && "done" in out) {
        expect(out.done.outcome).toBe(ESCALATE);
        expect(out.done.detail).toContain("pager_unrecognized");
        expect(out.done.list?.complete).toBe(false);
      }
      expect(clicks).toEqual([]);
    } finally {
      recorder.close();
    }
  });
});
