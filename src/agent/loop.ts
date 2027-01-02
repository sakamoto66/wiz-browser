/** The agent loop: Layer 1 (facts/diff/candidates) -> Layer 2 (Jev) -> Layer 3 (fast-path/scans/arbiter). */

import type { Recorder } from "../core/metrics.ts";
import { type Action, type Plan, type Policy, StalePage } from "../core/types.ts";
import { Attempt, throwIfAborted } from "./attempt.ts";
import { DeadEnd } from "./dead-end.ts";
import { Decline } from "./decline.ts";
import { noteDropped, noteRefused } from "./execute.ts";
import { executed, sentBeforeStop, stopReason } from "./guards.ts";
import { actOnDecision } from "./loop-act.ts";
import { type LoopContext, recoverStuck, type StepSignal } from "./loop-context.ts";
import { judgeStep, prepareJudgement } from "./loop-judge.ts";
import { observeStep, runShortcuts } from "./loop-observe.ts";
import { type Actor, type AgentOptions, type AgentResult, ATTEMPT_BUDGET, Budget, STUCK } from "./outcomes.ts";
import { PressGate, PressLedger } from "./press-gate.ts";
import { refusal } from "./readonly.ts";
import { AgentState } from "./state.ts";
import { evaluateGlobalStopIf } from "./stop-if.ts";
import { ValueGuard } from "./value-guard.ts";
import { VisionFallback } from "./vision-fallback.ts";

const MAX_WALL_MS = 180_000;
const OPERABLE = new Set(["click", "hover", "fill", "select", "upload"]);

/** Runs one agent attempt until a terminal AgentResult is produced. */
export async function runAgent(
  browser: Actor,
  policy: Policy,
  plan: Plan,
  recorder: Recorder,
  budget: Budget = new Budget(),
  options: AgentOptions = {},
): Promise<AgentResult> {
  const ctx = await openLoop(browser, policy, plan, recorder, budget, options);
  const { run } = ctx;
  const deadEnd = new DeadEnd(run);
  const started = ctx.started;
  const answered = options.resumed ? run.history.length : 0;
  // The state starts anew with each call; without this, Jev could send a silent request a second time.
  if (options.resumed) {
    for (const h of sentBeforeStop(run.history, run.page, run.number))
      ctx.state.noteSilentMutationClick(String(h.url ?? ""), `click:${String(h.action ?? "")}`);
  }

  while (true) {
    run.throwIfAborted();
    if (performance.now() - started >= MAX_WALL_MS) return run.finish(ATTEMPT_BUDGET, "wall-clock budget exceeded");
    ctx.step += 1;

    ctx.attempted = null;
    try {
      const stop = stopReason(run.history, run.page, run.number, budget, run.decisions, answered);
      if (stop) {
        if (stop[0] !== STUCK) return run.finish(stop[0], stop[1]);
        // Recovery may press a control through Vision, so its errors end the run like those of a step.
        const rec = await recoverStuck(ctx, stop[1]);
        if (rec !== "next") return rec;
        continue;
      }
      const signal = await runStep(ctx, deadEnd);
      if (signal && signal !== "next") return signal;
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (error instanceof StalePage) {
        await dropStaleStep(ctx, error);
        continue;
      }
      const failed = run.failure(error);
      if (failed) return failed;
      throw error;
    } finally {
      run.flushCalls();
    }
  }
}

async function openLoop(
  browser: Actor,
  policy: Policy,
  plan: Plan,
  recorder: Recorder,
  budget: Budget,
  options: AgentOptions,
): Promise<LoopContext & { started: number }> {
  const started = performance.now();
  throwIfAborted(options.signal);
  const initialPage = options.page || (await browser.observe());
  throwIfAborted(options.signal);

  if (plan.attempt_started_ts === undefined) plan.attempt_started_ts = (options.now ?? Date.now)();
  const run = new Attempt({
    ...options,
    browser,
    policy,
    plan,
    recorder,
    started,
    page: initialPage,
    history: options.history ?? [],
    onChange: options.onChange ?? (() => {}),
    decisions: options.decisions ?? 0,
  });
  const ro = options.readOnly ?? null;
  // The press ledger lives in the plan, so a press record survives into the next call (section 4).
  const ledger = new PressLedger(plan);
  ledger.beginCall();
  const gate = new PressGate({
    ledger,
    save: options.savePress,
    saveUpgrade: options.savePressUpgrade,
    restart: options.restart,
    note: options.note,
    watchSent: (cb) => browser.watchSent?.(cb),
  });
  const state = new AgentState();
  state.ledger = ledger;
  state.gate = gate;
  // Counts are per goal (section 4): a new goal asking for more presses starts from zero.
  for (const entry of ledger.entries) {
    if (entry.goalHash !== ledger.goalHash) continue;
    if (entry.state === "not_sent" || (entry.ref.kind !== "click" && entry.ref.kind !== "click_box")) continue;
    const sig = `click:${entry.ref.label}`;
    state.presses.set(sig, (state.presses.get(sig) ?? 0) + 1);
  }
  for (const count of ledger.counts) {
    if (count.goalHash === ledger.goalHash && count.ref.kind === "click")
      state.pressCounts.set(count.ref.label, count.asked);
  }
  if (options.savePress) browser.requirePressGate?.();
  return {
    started,
    browser,
    policy,
    plan,
    budget,
    options,
    run,
    state,
    decline: new Decline(run),
    valueGuard: new ValueGuard(),
    auxTriedFields: new Set<string>(),
    replanState: { count: 0, lastStep: 0, sameUrlSteps: 0, lastUrl: "" },
    visCtx: { vision: new VisionFallback(), readOnly: ro, memory: options.memory, screenshots: options.screenshots },
    refuse: ro ? (a: Action) => refusal(a, ro) : null,
    allValues: [...(plan.values ?? []), ...(plan.files ?? [])],
    startUrl: String(initialPage.url ?? ""),
    prevPage: null,
    step: 0,
    attempted: null,
  };
}

/** One step: observe, try the shortcuts, ask Jev, then act. */
async function runStep(ctx: LoopContext, deadEnd: DeadEnd): Promise<StepSignal> {
  const { run, browser } = ctx;
  if (ctx.step > 1 && !(await browser.fresh(run.page))) {
    run.page = await browser.observe();
    run.throwIfAborted();
    run.onChange(run.page);
  }
  const stopGuard = await evaluateGlobalStopIf(run, ctx.options, "observe");
  if (stopGuard.done) return stopGuard.done;

  const seen = await observeStep(ctx);
  const noOps =
    executed(run.history).length === 0 &&
    seen.facts.unseenCanvases === 0 &&
    !seen.allActions.some((a) => OPERABLE.has(String(a.kind ?? "")));
  if (noOps && (await deadEnd.leaves())) {
    ctx.prevPage = null;
    return "next";
  }

  const shortcut = await runShortcuts(ctx, seen);
  if (shortcut) return shortcut;

  const prepared = await prepareJudgement(ctx, seen);
  if (prepared.signal) return prepared.signal;
  const judged = await judgeStep(ctx, seen, prepared.needsVisual);
  return actOnDecision(ctx, seen, judged);
}

/** The page changed under the decision: record what was not done and look again. */
async function dropStaleStep(ctx: LoopContext, error: StalePage): Promise<void> {
  const { run, browser, attempted } = ctx;
  const observed = run.page;
  run.page = await browser.observe();
  run.throwIfAborted();
  if (attempted) noteRefused(run.recorder, run.history, attempted, error, observed, run.page, run.number);
  else noteDropped(run.recorder, run.number, null, error.message, error.changed.length ? error.changed : undefined);
  run.onChange(run.page);
}
