/** `checkpoint`: final checkpoints and checkpoint steps, `on_fail`, `reason`, and the stop after a commit. */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import * as agent from "../src/agent/index.ts";
import type { Actor } from "../src/agent/outcomes.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Plan, Policy } from "../src/core/types.ts";
import { passedCheckpoints, validateCheckpoints } from "../src/service/do-receipt.ts";
import { distillFromLog } from "../src/storage/playbook/distill.ts";
import { parseSteps, serializeSteps } from "../src/storage/playbook/steps.ts";
import { validatePlaybookRules } from "../src/storage/playbook.ts";
import { tmpPath } from "./helpers.ts";

/** Jev claims completion at once; `perceived` counts how often it was asked. */
function claimsDone() {
  const seen = { perceived: 0 };
  const policy: Policy = {
    name: "stub",
    calls: [],
    config: () => ({}),
    perceive: async () => {
      seen.perceived += 1;
      return {
        goalDone: 0.99,
        hasBlocker: 0,
        scores: new Map(),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.95,
      };
    },
  };
  return { policy, seen };
}

function pageWith(text: string, buttons: string[] = []) {
  const clicked: string[] = [];
  const browser: Actor = {
    observe: async () => ({
      url: "https://shop.test/order",
      title: "Order",
      h: 800,
      scroll: { y: 0, height: 800 },
      text,
      actions: buttons.map((label, i) => ({ id: `e${i}`, node: i + 1, role: "button", kind: "click", label })),
    }),
    fresh: async () => true,
    act: async (a) => {
      clicked.push(String(a.label));
    },
  };
  return { browser, clicked };
}

async function run(browser: Actor, policy: Policy, plan: Plan) {
  const recorder = new Recorder(join(tmpPath(), "log.jsonl"));
  try {
    return await agent.runAgent(browser, policy, plan, recorder);
  } finally {
    recorder.close();
  }
}

const final = (on_fail: "stop" | "continue_work" | "human" | "warn", expected = "text:Ordered"): Plan => ({
  goal: "Order",
  values: [],
  checkpoints: [{ expect: [expected], on_fail, reason: "No confirmation" }],
});

describe("final checkpoints", () => {
  test("a met checkpoint ends done", async () => {
    const res = await run(pageWith("Ordered").browser, claimsDone().policy, final("stop"));
    expect(res.outcome).toBe(agent.GOAL_REPORTED);
  });

  test.each([
    ["stop", agent.CHECK_FAILED, 1],
    ["continue_work", agent.CHECK_FAILED, 3],
    ["human", agent.NEEDS_HUMAN, 1],
    ["warn", agent.CHECK_FAILED, 1],
  ] as const)("unmet on_fail=%s", async (onFail, outcome, asked) => {
    const jev = claimsDone();
    const res = await run(pageWith("Error").browser, jev.policy, final(onFail));
    expect(res.outcome).toBe(outcome);
    expect(res.detail).toContain("No confirmation");
    expect(jev.seen.perceived).toBe(asked);
  });

  test("validateCheckpoints defaults to continue_work and refuses an unknown action", () => {
    expect(validateCheckpoints([{ expect: ["text:A"] }])).toEqual([{ expect: ["text:A"], on_fail: "continue_work" }]);
    expect(() => validateCheckpoints([{ expect: [] }])).toThrow(/expect/);
    expect(() => validateCheckpoints([{ expect: ["text:A"], on_fail: "retry" as never }])).toThrow(/on_fail/);
  });
});

describe("checkpoint steps", () => {
  const order = (on_fail: "stop" | "continue_work" | "warn", kind: "workflow" | "e2e" = "workflow"): Plan => ({
    goal: "Order",
    values: [],
    playbook_kind: kind,
    steps: [
      { what: "Place order", actor: "agent", action: "click", target: "Place order" },
      { what: "Confirm", actor: "agent", action: "checkpoint", checks: ["text:Ordered"], on_fail },
      { what: "Close", actor: "agent", action: "click", target: "Close" },
    ],
  });

  test("continue_work stops after a commit button was pressed, so it is not pressed again", async () => {
    const { browser, clicked } = pageWith("Error", ["Place order", "Close"]);
    const jev = claimsDone();
    const res = await run(browser, jev.policy, order("continue_work"));
    expect(res.outcome).toBe(agent.CHECK_FAILED);
    expect(clicked).toEqual(["Place order"]);
    expect(jev.seen.perceived).toBe(0);
  });

  test("continue_work without a commit lets Jev act, within the done gate's limit", async () => {
    const jev = claimsDone();
    const res = await run(pageWith("Error").browser, jev.policy, {
      goal: "Open",
      values: [],
      steps: [
        { what: "Confirm", actor: "agent", action: "checkpoint", checks: ["text:Ready"], on_fail: "continue_work" },
      ],
    });
    expect(res.outcome).toBe(agent.CHECK_FAILED);
    expect(jev.seen.perceived).toBeGreaterThan(0);
  });

  test("warn runs the rest and still ends check_failed", async () => {
    const { browser, clicked } = pageWith("Error", ["Place order", "Close"]);
    const res = await run(browser, claimsDone().policy, order("warn", "e2e"));
    expect(clicked).toEqual(["Place order", "Close"]);
    expect(res.outcome).toBe(agent.CHECK_FAILED);
  });

  test("steps keep expect and on_fail through parse and serialize; e2e refuses continue_work", () => {
    const [step] = parseSteps([{ action: "checkpoint", expect: ["text:A"], on_fail: "human", reason: "Look" }]);
    expect(step).toMatchObject({ action: "checkpoint", checks: ["text:A"], on_fail: "human", reason: "Look" });
    const lines: string[] = [];
    serializeSteps(lines, [step]);
    expect(lines).toContain('expect = ["text:A"]');
    expect(lines).toContain('on_fail = "human"');
    const invalid = { steps: [{ action: "checkpoint", checks: ["text:A"], on_fail: "continue_work" }], kind: "e2e" };
    expect(() => validatePlaybookRules(invalid)).toThrow(/e2e/);
    expect(() => validatePlaybookRules({ steps: [{ action: "checkpoint" }] })).toThrow(/expect/);
  });
});

describe("distilling", () => {
  test("keeps passed final checkpoints with on_fail and reason, not as plain checks", () => {
    const points = validateCheckpoints([
      { expect: ["text:Ordered"], on_fail: "human", reason: "Look" },
      { expect: ["text:Missing"], on_fail: "warn" },
    ]);
    const passed = passedCheckpoints(points, [
      { check: "text:Ordered", verdict: "PASS" },
      { check: "text:Missing", verdict: "FAIL" },
    ]);
    expect(passed).toEqual([points[0]]);

    const log = join(tmpPath(), "run.jsonl");
    const url = "https://shop.test/order";
    const lines = [
      { type: "run_start", goal: "Order", url },
      { type: "step", step: 1, attempt: 1, kind: "click", action: "Place order", url, page_changed: true },
      { type: "verify", attempt: 1, scope: "final", checks: ["text:Ordered"] },
      { type: "checkpoints", attempt: 1, passed },
    ];
    writeFileSync(log, lines.map((line) => JSON.stringify(line)).join("\n"));
    const { spec } = distillFromLog({ id: "shop/order", logPath: log });
    expect(spec.checks).toEqual([]);
    expect(spec.step_specs?.at(-1)).toMatchObject({
      action: "checkpoint",
      checks: ["text:Ordered"],
      on_fail: "human",
      reason: "Look",
    });
  });
});
