/** `checkpoint`: final checkpoints and checkpoint steps, `on_fail`, `reason`, and the stop after a commit. */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import * as agent from "../src/agent/index.ts";
import type { Actor } from "../src/agent/outcomes.ts";
import { maskCheckpoints, masker } from "../src/core/mask.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Plan, Policy } from "../src/core/types.ts";
import { applyPlaybookReceipt, passedCheckpoints, validateCheckpoints } from "../src/service/do-receipt.ts";
import { compilePhases, resolveSessionSpec } from "../src/service/do-spec.ts";
import type { DoResult } from "../src/service/types.ts";
import { distillFromLog } from "../src/storage/playbook/distill.ts";
import { distillFromHistory } from "../src/storage/playbook/distill-history.ts";
import { serializeSteps } from "../src/storage/playbook/serialize.ts";
import { parseSteps } from "../src/storage/playbook/steps.ts";
import {
  approvePlaybook,
  loadPlaybook,
  type PlaybookSpec,
  savePlaybook,
  validatePlaybookRules,
} from "../src/storage/playbook.ts";
import { finalCheckpoint, tmpPath } from "./helpers.ts";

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
      { what: "Confirm", actor: "agent", action: "checkpoint", expect: ["text:Ordered"], on_fail },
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
        { what: "Confirm", actor: "agent", action: "checkpoint", expect: ["text:Ready"], on_fail: "continue_work" },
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
    expect(step).toMatchObject({ action: "checkpoint", expect: ["text:A"], on_fail: "human", reason: "Look" });
    const lines: string[] = [];
    serializeSteps(lines, [step]);
    expect(lines).toContain('expect = ["text:A"]');
    expect(lines).toContain('on_fail = "human"');
    const invalid = { steps: [{ action: "checkpoint", expect: ["text:A"], on_fail: "continue_work" }], kind: "e2e" };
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
    expect(spec.step_specs?.at(-1)).toMatchObject({
      action: "checkpoint",
      expect: ["text:Ordered"],
      on_fail: "human",
      reason: "Look",
    });
  });
});

describe("approval needs a final checkpoint", () => {
  const draft = (id: string, extra: Partial<PlaybookSpec> = {}) =>
    savePlaybook(
      {
        id,
        title: id,
        status: "draft",
        domains: ["shop.test"],
        start_url: "https://shop.test/",
        mode: "normal",
        facts: [],
        params: {},
        steps: [],
        step_specs: [{ what: 'Click "Add"', actor: "agent", action: "click", target: "Add" }],
        stop_if: [],
        allowed_domains: [],
        ...extra,
      },
      "user",
    ).id;

  test("e2e is refused without one, whatever reason it gives", () => {
    const id = draft("approve/e2e", { kind: "e2e", no_checkpoint_reason: "nothing to see" });
    expect(() => approvePlaybook(id)).toThrow(/without a final check/);
  });

  test("workflow is approved with one, or with a written reason that survives the file", () => {
    expect(() => approvePlaybook(draft("approve/none"))).toThrow(/no_checkpoint_reason/);
    const approved = approvePlaybook(draft("approve/reason", { no_checkpoint_reason: "The page does not change" }));
    expect(approved.status).toBe("approved");
    expect(loadPlaybook("approve/reason")?.no_checkpoint_reason).toBe("The page does not change");
    const checked = draft("approve/checked", { step_specs: [finalCheckpoint(["text:Added"])] });
    expect(approvePlaybook(checked).status).toBe("approved");
  });

  test("a done run without one says completion was not checked", () => {
    const playbook = loadPlaybook(draft("approve/run", { no_checkpoint_reason: "No confirmation shown" }));
    const run = (checkpoints?: unknown[]) => {
      const result = { status: "done" } as DoResult;
      applyPlaybookReceipt({
        result,
        state: { plan: { checkpoints } } as never,
        agentResult: { decisions: 0, elapsed_ms: 0 } as never,
        playbook,
      });
      return result.unconfirmed;
    };
    expect(run()).toBe("Completion was not checked (no final checkpoint): No confirmation shown");
    expect(run([{ expect: ["text:Added"], on_fail: "stop" }])).toBeUndefined();
  });
});

describe("a finish outside the done gate still judges the final checkpoints", () => {
  const stopOnText = (expected: string): Plan => ({
    goal: "Buy the item. Stop when Thanks is shown",
    values: [],
    steps: [{ what: 'Click "Buy"', actor: "agent", action: "click", target: "Buy", role: "button" }],
    checkpoints: [{ expect: [expected], on_fail: "stop" }],
  });

  test("goal text `Stop when … is shown` does not skip an unmet one", async () => {
    const { browser, clicked } = pageWith("Thanks", ["Buy"]);
    const result = await run(browser, claimsDone().policy, stopOnText("text:Order number"));
    expect(clicked).toEqual(["Buy"]);
    expect(result.outcome).toBe(agent.CHECK_FAILED);
  });

  test("a met one is recorded as judged", async () => {
    const { browser } = pageWith("Thanks", ["Buy"]);
    const result = await run(browser, claimsDone().policy, stopOnText("text:Thanks"));
    expect(result.outcome).toBe(agent.GOAL_REPORTED);
    expect(result.check_items).toEqual([expect.objectContaining({ check: "text:Thanks", verdict: "PASS" })]);
  });

  test("only completion.ts creates GOAL_REPORTED, so no finish can skip the obligations", () => {
    const creators = readdirSync("src/agent")
      .filter(
        (file) => file.endsWith(".ts") && file !== "completion.ts" && file !== "outcomes.ts" && file !== "index.ts",
      )
      .filter((file) => /finish\(\s*GOAL_REPORTED/.test(readFileSync(join("src/agent", file), "utf8")))
      .sort();
    expect(creators).toEqual([]);
  });

  test("Stop when … suppresses explicit_stop after continue_work rejection and shares verifyRejections", async () => {
    const plan: Plan = {
      goal: "Open the item. Stop when Thanks is shown",
      values: [],
      steps: [{ what: 'Click "Open"', actor: "agent", action: "click", target: "Open", role: "button" }],
      checkpoints: [{ expect: ["text:Order number"], on_fail: "continue_work" }],
    };

    // Case A: Jev keeps claiming done -> total 2 rejections (1 from fast-path + 1 from done-gate), then CHECK_FAILED.
    const doneJev = claimsDone();
    const failed = await run(pageWith("Thanks", ["Open"]).browser, doneJev.policy, structuredClone(plan));
    expect(failed.outcome).toBe(agent.CHECK_FAILED);
    expect(doneJev.seen.perceived).toBe(2);

    // Case B: Jev takes 3 actions while "Thanks" stays visible, then "Order number" appears -> GOAL_REPORTED.
    let clicks = 0;
    const nextLabels = ["Start", "View details", "Load receipt", "Show code", "Done"];
    const browser: Actor = {
      observe: async () => ({
        url: `https://shop.test/order/${clicks}`,
        marker: clicks,
        title: "Order",
        h: 800,
        scroll: { y: 0, height: 800 },
        text: clicks >= 4 ? "Thanks Order number 99" : `Thanks step ${clicks}`,
        actions: [
          { id: "e0", node: 1, role: "button", kind: "click", label: "Open" },
          { id: "e1", node: 2, role: "button", kind: "click", label: nextLabels[clicks] ?? "Done" },
        ],
      }),
      fresh: async () => true,
      act: async () => {
        clicks += 1;
      },
    };
    const actingPolicy: Policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async ({ candidates }) => {
        if (clicks >= 4) {
          return {
            goalDone: 0.99,
            hasBlocker: 0,
            scores: new Map(),
            destructive: new Map(),
            fillValue: null,
            confidence: 0.95,
          };
        }
        const nextBtn = candidates.find((c) => c.raw.label === nextLabels[clicks]);
        return {
          goalDone: 0.1,
          hasBlocker: 0,
          scores: new Map(nextBtn ? [[nextBtn.key, 3.8]] : []),
          destructive: new Map(),
          fillValue: null,
          confidence: 0.9,
        };
      },
    };
    const ok = await run(browser, actingPolicy, structuredClone(plan));
    expect(ok).toMatchObject({ outcome: agent.GOAL_REPORTED });
    expect(clicks).toBe(4);
  });

  test("wait_ms page update during runFinalCheckpoints notifies onChange", async () => {
    const pages: string[] = [];
    const updatedPage = {
      url: "https://shop.test/order",
      title: "Order",
      h: 800,
      scroll: { y: 0, height: 800 },
      text: "Ordered",
      actions: [],
    };
    const recorder = new Recorder(join(tmpPath(), "onchange.jsonl"));
    try {
      const res = await agent.runAgent(
        pageWith("Pending").browser,
        claimsDone().policy,
        final("stop"),
        recorder,
        new agent.Budget(),
        {
          onChange: (p) => pages.push(String(p.text ?? "")),
          evalChecks: async () => ({
            verdict: "PASS",
            items: [{ check: "text:Ordered", verdict: "PASS", evidence: "ok", deterministic: true }],
            failed: [],
            page: updatedPage,
          }),
        },
      );
      expect(res.outcome).toBe(agent.GOAL_REPORTED);
      expect(pages).toContain("Ordered");
    } finally {
      recorder.close();
    }
  });
});

describe("round 2 P1 regressions", () => {
  test("P1#1: trailing checkpoint with id/when/wait_ms/next stays in steps and supports forward jump", async () => {
    const saved = savePlaybook(
      {
        id: "p1/trailing-fields",
        title: "Trailing fields",
        status: "draft",
        domains: ["shop.test"],
        start_url: "https://shop.test/order",
        mode: "normal",
        facts: [],
        params: {},
        steps: [],
        step_specs: [
          {
            id: "b1",
            what: "Branch to final",
            actor: "agent",
            action: "branch",
            when: ["text:Ready"],
            then_goto: "final_ok",
            else_goto: "$stop",
          },
          { what: "Skipped click", actor: "agent", action: "click", target: "Skip" },
          {
            id: "final_ok",
            what: "Final check",
            actor: "agent",
            action: "checkpoint",
            expect: ["text:Ready"],
            wait_ms: 1500,
          },
        ],
        stop_if: [],
        allowed_domains: [],
      },
      "user",
    );
    const spec = resolveSessionSpec({ playbook: saved.id }, saved, []);
    expect(spec.steps?.at(-1)).toMatchObject({ id: "final_ok", action: "checkpoint", wait_ms: 1500 });
    expect(spec.checkpoints).toBeUndefined();

    const { browser, clicked } = pageWith("Ready", ["Skip"]);
    const res = await run(browser, claimsDone().policy, {
      goal: spec.goal,
      values: spec.values,
      steps: spec.steps,
      step_cursor: 0,
    });
    expect(res.outcome).toBe(agent.GOAL_REPORTED);
    expect(clicked).toEqual([]);
    expect(res.check_items).toEqual(
      expect.arrayContaining([expect.objectContaining({ step_id: "final_ok", verdict: "PASS" })]),
    );

    const doRes = { status: "done" } as DoResult;
    applyPlaybookReceipt({
      result: doRes,
      state: { plan: { checkpoints: spec.checkpoints } } as never,
      agentResult: { decisions: 0, elapsed_ms: 0 } as never,
      playbook: saved,
      checkItems: res.check_items,
    });
    expect(doRes.unconfirmed).toBeUndefined();

    // A final checkpoint that never ran (skipped by `when`, jumped past) confirms nothing.
    const skipped = { status: "done", text: "page" } as DoResult;
    applyPlaybookReceipt({
      result: skipped,
      state: { plan: {} } as never,
      agentResult: { decisions: 0, elapsed_ms: 0 } as never,
      playbook: saved,
      checkItems: [{ check: "text:Ready", verdict: "PASS", evidence: "ok", deterministic: true, step_index: 0 }],
    });
    expect(skipped.unconfirmed).toContain("Completion was not checked");
    expect(skipped.text).toBe("page");

    // Checkpoint-only playbook does not leak final checkpoint summary into notes.
    const chkOnly = savePlaybook(
      {
        id: "p1/chk-only",
        title: "Chk only",
        status: "draft",
        domains: ["shop.test"],
        start_url: "https://shop.test/order",
        mode: "normal",
        facts: [],
        params: {},
        steps: [],
        step_specs: [finalCheckpoint(["text:Ready"])],
        stop_if: [],
        allowed_domains: [],
      },
      "user",
    );
    expect(resolveSessionSpec({ playbook: chkOnly.id }, chkOnly, []).notes).toEqual([]);
  });

  test("P1#2: committed() catches Tier 2 commits and sent_request, but not Tier 0 Apply Filters", async () => {
    for (const label of ["Delete", "削除", "Post", "投稿", "Publish", "Approve"]) {
      const { browser, clicked } = pageWith("Error", [label, "Close"]);
      const jev = claimsDone();
      const res = await run(browser, jev.policy, {
        goal: "Mutate",
        values: [],
        steps: [
          { what: label, actor: "agent", action: "click", target: label },
          { what: "Check", actor: "agent", action: "checkpoint", expect: ["text:Done"], on_fail: "continue_work" },
        ],
      });
      expect(res.outcome).toBe(agent.CHECK_FAILED);
      expect(clicked).toEqual([label]);
      expect(jev.seen.perceived).toBe(0);
    }

    // Generic button label that actually sent a mutating HTTP request still stops continue_work.
    const sentBrowser: Actor = {
      ...pageWith("Error", ["OK"]).browser,
      sentRequest: async () => true,
    };
    const sentJev = claimsDone();
    const sentRes = await run(sentBrowser, sentJev.policy, {
      goal: "Mutate",
      values: [],
      steps: [
        { what: "OK", actor: "agent", action: "click", target: "OK" },
        { what: "Check", actor: "agent", action: "checkpoint", expect: ["text:Done"], on_fail: "continue_work" },
      ],
    });
    expect(sentRes.outcome).toBe(agent.CHECK_FAILED);
    expect(sentJev.seen.perceived).toBe(0);

    // Tier 0 "Apply Filters" is NOT a commit: continue_work still lets Jev work.
    const filterJev = claimsDone();
    const filterRes = await run(pageWith("Error", ["Apply Filters"]).browser, filterJev.policy, {
      goal: "Filter",
      values: [],
      steps: [
        { what: "Filter", actor: "agent", action: "click", target: "Apply Filters" },
        { what: "Check", actor: "agent", action: "checkpoint", expect: ["text:Done"], on_fail: "continue_work" },
      ],
    });
    expect(filterRes.outcome).toBe(agent.CHECK_FAILED);
    expect(filterJev.seen.perceived).toBeGreaterThan(0);
  });

  test("a commit of an earlier attempt, or one of unknown result, still stops continue_work after a restart", async () => {
    const pressed = { step: 1, attempt: 1, kind: "click", action: "注文を確定", page_changed: true };
    const harmless = { ...pressed, action: "Apply Filters" };
    const attempt2 = async (history: object[], mark: Partial<Plan> = {}) => {
      const jev = claimsDone();
      const recorder = new Recorder(join(tmpPath(), "log.jsonl"));
      const plan: Plan = {
        goal: "Order",
        values: [],
        attempt: 2,
        checkpoints: [{ expect: ["text:Thank you"], on_fail: "continue_work" }],
        ...mark,
      };
      try {
        const res = await agent.runAgent(pageWith("Error").browser, jev.policy, plan, recorder, undefined, { history });
        return { outcome: res.outcome, asked: jev.seen.perceived };
      } finally {
        recorder.close();
      }
    };
    const worksOn = await attempt2([harmless]);
    expect(worksOn.asked).toBeGreaterThan(1);
    expect(await attempt2([pressed])).toEqual({ outcome: agent.CHECK_FAILED, asked: 1 });
    expect(await attempt2([harmless], { uncertain_attempt: 1 })).toEqual({ outcome: agent.CHECK_FAILED, asked: 1 });
  });

  test("P1#3: compilePhases rejects legacy checks and assert keys", () => {
    expect(() => compilePhases([{ goal: "Step 1", checks: ["text:Done"] } as never])).toThrow(/`checks` was removed/);
    expect(() => compilePhases([{ goal: "Step 1", assert: ["text:Done"] } as never])).toThrow(/`assert` was removed/);
  });

  test("P1#5: checkpoint logging and distillation mask typed values", async () => {
    const mask = masker([{ label: "email", value: "alice@secret.example" }]);
    const maskedPts = maskCheckpoints(
      [
        {
          expect: ["field:Email=alice@secret.example"],
          on_fail: "stop",
          reason: "alice@secret.example missing",
        },
      ],
      mask,
    );
    expect(maskedPts).toEqual([{ expect: ["field:Email={email}"], on_fail: "stop", reason: "{email} missing" }]);

    const log = join(tmpPath(), "masked-step.jsonl");
    const recorder = new Recorder(log);
    try {
      await agent.runAgent(
        pageWith("alice@secret.example").browser,
        claimsDone().policy,
        {
          goal: "Check email",
          values: [{ label: "email", value: "alice@secret.example" }],
          steps: [
            {
              what: "Verify email",
              actor: "agent",
              action: "checkpoint",
              expect: ["text:alice@secret.example"],
            },
          ],
        },
        recorder,
      );
    } finally {
      recorder.close();
    }
    const rawLog = readFileSync(log, "utf8");
    expect(rawLog).not.toContain("alice@secret.example");
    expect(rawLog).toContain("text:{email}");
  });

  test("P1#5: a distilled checkpoint declares the param its masked value names", () => {
    const spec = distillFromHistory({
      id: "p1/masked-params",
      startUrl: "https://shop.test/order",
      history: [],
      valueLabels: ["First name", "email", "City"],
      checkpoints: [
        {
          expect: ["text:{First name}", "text:{email}", "text:{City}", "number:Total<={limit}"],
          on_fail: "stop",
          reason: "{First name}",
        },
      ],
    });
    const [step] = spec.step_specs ?? [];
    expect(step?.expect).toEqual(["text:{first_name}", "text:{email}", "text:{city}", "number:Total<={limit}"]);
    expect(step?.reason).toBe("{first_name}");
    expect(Object.keys(spec.params).sort()).toEqual(["city", "email", "first_name", "limit"]);
    expect(spec.steps).toEqual([expect.not.stringContaining("First name")]);
  });

  test("P1#6: warn checkpoint does not mutate state before a continue_work retry and clears once met", async () => {
    let saved = false;
    const browser: Actor = {
      observe: async () => ({
        url: "https://shop.test/order",
        title: "Order",
        h: 800,
        scroll: { y: 0, height: 800 },
        text: saved ? "Banner Saved" : "Draft",
        actions: [{ id: "e0", node: 1, role: "button", kind: "click", label: "Edit" }],
      }),
      fresh: async () => true,
      act: async () => {
        saved = true;
      },
    };
    let stepCalls = 0;
    const policy: Policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async ({ candidates }) => {
        stepCalls += 1;
        if (stepCalls === 2) {
          const btn = candidates.find((c) => c.raw.label === "Edit");
          return {
            goalDone: 0.1,
            hasBlocker: 0,
            scores: new Map(btn ? [[btn.key, 3.8]] : []),
            destructive: new Map(),
            fillValue: null,
            confidence: 0.9,
          };
        }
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
    const plan: Plan = {
      goal: "Save draft",
      values: [],
      checkpoint_warnings: { "final:0": { verdict: "FAIL", message: "stale warning" } },
      checkpoints: [
        { expect: ["text:Banner"], on_fail: "warn", reason: "No banner" },
        { expect: ["text:Saved"], on_fail: "continue_work", reason: "Not saved" },
      ],
    };
    const res = await run(browser, policy, plan);
    expect(res.outcome).toBe(agent.GOAL_REPORTED);
    expect(plan.checkpoint_warnings).toBeUndefined();
    expect(res.check_items?.every((i) => i.verdict === "PASS")).toBe(true);
  });
});
