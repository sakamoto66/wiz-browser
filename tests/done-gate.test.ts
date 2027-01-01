// biome-ignore-all lint/suspicious/noTemplateCurlyInString: ${VAR} is aux.json syntax.
/** Unit tests for Pillar 3: unified completion gate, mutation-execution invariant, and orders scan persistence. */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { Attempt } from "../src/agent/attempt.ts";
import { runSectionScansWithAux } from "../src/agent/aux-luna.ts";
import { runAuxReplanStep, runAuxVisualStuck } from "../src/agent/aux-visual.ts";
import { complete } from "../src/agent/completion.ts";
import { verifyBeforeFinalize } from "../src/agent/done-gate.ts";
import { asksChange } from "../src/agent/goal-intent.ts";
import { type Actor, CHECK_FAILED, ESCALATE, GOAL_REPORTED } from "../src/agent/outcomes.ts";
import { AgentState } from "../src/agent/state.ts";
import { VisionFallback } from "../src/agent/vision-fallback.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Policy } from "../src/core/types.ts";
import { home } from "../src/core/workspace.ts";
import { tmpPath } from "./helpers.ts";

function enableAuxVision() {
  mkdirSync(home(), { recursive: true });
  writeFileSync(
    join(home(), "aux.json"),
    JSON.stringify({
      default: "luna",
      default_vision: "luna",
      models: {
        luna: { protocol: "openai-responses", model: "gpt-6-luna", api_key: "${OPENAI_API_KEY}", vision: true },
      },
    }),
  );
  vi.stubEnv("OPENAI_API_KEY", "test-key");
}

function stubFetch(outputText: string): typeof fetch {
  return async () =>
    new Response(JSON.stringify({ output_text: outputText, usage: { input_tokens: 50, output_tokens: 10 } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
}

const stubPolicy: Policy = {
  name: "stub",
  calls: [],
  config: () => ({}),
  perceive: async () => ({
    goalDone: 0,
    hasBlocker: 0,
    scores: new Map(),
    destructive: new Map(),
    fillValue: null,
    confidence: 1,
  }),
};

describe("Pillar 3: asksChange & mutation-execution invariant", () => {
  test("asksChange recognizes voting/posting/inviting mutations without flagging read queries", () => {
    expect(asksChange("Downvote the first post")).toBe(true);
    expect(asksChange("Upvote the top comment")).toBe(true);
    expect(asksChange("Create a new post titled Hello")).toBe(true);
    expect(asksChange("Comment on the admin post")).toBe(true);
    expect(asksChange("Invite alice to the project")).toBe(true);
    expect(asksChange("Who wrote the top post?")).toBe(false);
    expect(asksChange("Count all comments on this page")).toBe(false);
    expect(asksChange("Find the cheapest product")).toBe(false);
  });

  test("aux_visual_read refuses to finish a mutation goal when 0 mutations executed (task 714 regression)", async () => {
    enableAuxVision();
    const browser: Actor = {
      observe: async () => ({ url: "https://forum.test/f/news", title: "News", text: "Post 1", actions: [] }),
      fresh: async () => true,
      act: async () => {},
      screenshotJpeg: async () => "AAAA",
    };
    const recorder = new Recorder(join(tmpPath(), "aux-nomut.jsonl"));
    const run = new Attempt({
      browser,
      policy: stubPolicy,
      plan: { goal: "Downvote the first post", values: [] },
      recorder,
      history: [],
      onChange: () => {},
      page: { url: "https://forum.test/f/news", title: "News", text: "Post 1", actions: [] },
      decisions: 0,
      started: performance.now(),
    });
    const state = new AgentState();
    const visCtx = { vision: new VisionFallback(), readOnly: null };

    // On stuck with 0 mutations, aux_visual_read("answer") must escalate rather than declare GOAL_REPORTED.
    const out = await runAuxVisualStuck(run, state, visCtx, {
      fetchFn: stubFetch('{"action":"answer","answer":"Downvote is already highlighted"}'),
    });
    recorder.close();

    expect(out.candidateDone).toBeUndefined();
    expect(out.done?.outcome).toBe(ESCALATE);
    expect(out.done?.detail).toContain("0 mutations executed");
  });

  test("aux_replan done claim retries when 0 mutations ran for a mutating goal, and routes through verifyBeforeFinalize otherwise", async () => {
    enableAuxVision();
    const browser: Actor = {
      observe: async () => ({ url: "https://forum.test/f/news", title: "News", text: "Post 1", actions: [] }),
      fresh: async () => true,
      act: async () => {},
    };
    const recorder = new Recorder(join(tmpPath(), "replan-gate.jsonl"));
    const run = new Attempt({
      browser,
      policy: stubPolicy,
      plan: { goal: "Upvote the first post", values: [] },
      recorder,
      history: [],
      onChange: () => {},
      page: { url: "https://forum.test/f/news", title: "News", text: "Post 1", actions: [] },
      decisions: 0,
      started: performance.now(),
    });
    const state = new AgentState();
    const visCtx = { vision: new VisionFallback(), readOnly: null };
    const replanState = { count: 0, lastStep: 0, sameUrlSteps: 5, lastUrl: "https://forum.test/f/news" };

    // 0 mutations executed -> rejected with retry
    const first = await runAuxReplanStep(run, state, replanState, visCtx, "https://forum.test/f/news", 6, new Map(), {
      fetchFn: stubFetch('{"action":"done","hint":"already upvoted"}'),
    });
    expect(first.retry).toBe(true);
    expect(first.done).toBeUndefined();
    expect(first.candidateDone).toBeUndefined();

    // Once a mutation ran, aux_replan returns candidateDone which must still satisfy verifyBeforeFinalize
    state.mutationsExecuted = 1;
    const second = await runAuxReplanStep(run, state, replanState, visCtx, "https://forum.test/f/news", 12, new Map(), {
      fetchFn: stubFetch('{"action":"done","hint":"upvoted"}'),
    });
    expect(second.candidateDone?.reason).toBe("upvoted");

    run.plan.checkpoints = [{ expect: ["text:Upvoted"], on_fail: "continue_work" }];
    const gatedFail = await verifyBeforeFinalize({
      run,
      state,
      options: {},
      reason: second.candidateDone?.reason ?? "",
      verifyRejections: 2,
    });
    recorder.close();
    expect(gatedFail.done?.outcome).toBe(CHECK_FAILED);
  });

  test("orders section scan preserves scanned row text in state, tacticalHints, and completion output", async () => {
    const browser: Actor = {
      observe: async () => ({
        url: "https://shop.test/sales/order/history",
        title: "My Orders",
        text: "",
        actions: [],
      }),
      evaluate: async (expr: string) => {
        if (expr.includes(".length")) return 2;
        if (expr.includes("orders-history") && expr.includes("tr.innerText")) {
          return [
            { key: "000188", line: "order=000188 | date=2026-01-02 | total=$42.00 | status=Complete" },
            { key: "000189", line: "order=000189 | date=2026-01-05 | total=$19.00 | status=Pending" },
          ];
        }
        return null;
      },
      fresh: async () => true,
      act: async () => {},
    };
    const recorder = new Recorder(join(tmpPath(), "orders-keep.jsonl"));
    const run = new Attempt({
      browser,
      policy: stubPolicy,
      plan: { goal: "Check my order 000188 details", values: [] },
      recorder,
      history: [],
      onChange: () => {},
      page: { url: "https://shop.test/sales/order/history", title: "My Orders", text: "", actions: [] },
      decisions: 0,
      started: performance.now(),
    });
    const state = new AgentState();

    const sec = await runSectionScansWithAux(run, state, browser, null, "https://shop.test/sales/order/history", 1);
    expect(sec?.doneAfter).toBe(false);
    expect(state.scannedSectionData).toContain("order=000188");
    expect(run.tacticalHints.some((h) => h.includes("order=000188"))).toBe(true);

    const res = (await complete({ run, state, options: {}, detail: "done" })).done;
    recorder.close();
    expect(res?.outcome).toBe(GOAL_REPORTED);
    expect(res?.extracted).toContain("order=000188");
  });
});
