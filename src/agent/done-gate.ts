/**
 * Completion verification gate for `decision.kind === "done"`:
 * enforces pending `[person]` human gates, inline `checks`, optional Aux Vision check,
 * Jev Vision verification, and visual goal answers before calling `finalizeDone`.
 */

import type { Page, PlanStep } from "../core/types.ts";
import { type Attempt, finalizeDone, pauseForHumanGate } from "./attempt.ts";
import { answerVisualQuestion, verifyVisualGoalDone } from "./auto-visual.ts";
import type { AuxReplanState } from "./aux-luna.ts";
import { type AuxVisualCtx, runAuxReplanStep, runAuxVisualDoneCheck, runAuxVisualStuck } from "./aux-visual.ts";
import { runFinalCheckpoints } from "./checkpoint.ts";
import { pendingHumanStep } from "./human-gate.ts";
import { type AgentOptions, type AgentResult, CHECK_FAILED, CHECK_INCONCLUSIVE, STUCK } from "./outcomes.ts";
import { applyJump, stopForStep, traceBase } from "./playbook-control.ts";
import type { AgentState } from "./state.ts";

export interface DoneGateOutcome {
  done?: AgentResult;
  retry?: boolean;
  beforePage?: Page;
  verifyRejections: number;
}

/**
 * Shared completion gate for non-Jev done claims (`aux_replan`, `aux_visual_read`, `auto_scan`):
 * enforces pending human gates, incomplete playbook steps, `verifyChecks`, and strict `assert` before finalizing.
 */
export async function verifyBeforeFinalize(params: {
  run: Attempt;
  state: AgentState;
  options: AgentOptions;
  reason: string;
  extra?: Partial<AgentResult>;
  verifyRejections?: number;
}): Promise<DoneGateOutcome> {
  const { run, state, options, reason, extra } = params;
  let verifyRejections = params.verifyRejections ?? 0;
  const pendingHuman = pendingHumanStep(run.plan);
  if (pendingHuman) {
    return { done: pauseForHumanGate(run, pendingHuman, "playbook_human_done_gate"), verifyRejections };
  }
  const steps = run.plan.steps;
  const cursor = run.plan.step_cursor ?? 0;
  if (steps?.length && cursor < steps.length) {
    const blocking = findBlockingStep(steps, cursor);
    if (blocking) {
      const current = steps[cursor];
      if (!current.action && current.actor !== "human" && !current.checks?.length) {
        if (!run.stepTraces.some((t) => t.index === cursor)) {
          run.stepTraces.push({ ...traceBase(cursor, current), mode: "jev_fallback" });
        }
        const jump = applyJump(run.plan, steps, cursor, current.next);
        if (jump === "$stop") {
          return { done: stopForStep(run, cursor, current), verifyRejections };
        }
        const nextCursor = run.plan.step_cursor ?? cursor + 1;
        const nextStep = steps[nextCursor];
        if (nextStep) {
          const msg = `Step #${cursor + 1} (${current.what}) completed; remaining step #${nextCursor + 1} (${nextStep.what}) must run before finishing.`;
          run.pushNote("verify", "PHASE_ADVANCE", msg);
          if (!isControlStep(nextStep)) {
            run.tacticalHints.push(`Proceed to next step: ${nextStep.what}`);
          }
          return { retry: true, verifyRejections };
        }
      } else {
        const msg = `Remaining step #${blocking.index + 1} (${blocking.step.what}) has not completed yet.`;
        if (verifyRejections >= 2) {
          return {
            done: run.finish(CHECK_FAILED, `Premature completion rejected: ${msg}`),
            verifyRejections,
          };
        }
        verifyRejections += 1;
        run.tacticalHints.push(`Cannot finish yet: ${msg}`);
        run.pushNote("verify", "STEPS_INCOMPLETE", msg);
        return { retry: true, verifyRejections };
      }
    }
  }
  if (options.verifyChecks) {
    const checkRes = await options.verifyChecks(run.page, {
      sinceTs: run.plan.attempt_started_ts,
    });
    run.throwIfAborted();
    if (checkRes.page) run.page = checkRes.page;
    if (!checkRes.ok) {
      if (verifyRejections >= 2) {
        if (checkRes.items?.length) run.checkItems.push(...checkRes.items);
        const outcome = checkRes.inconclusive ? CHECK_INCONCLUSIVE : CHECK_FAILED;
        return {
          done: run.finish(outcome, `verification checks failed: ${checkRes.failed.join("; ")}`),
          verifyRejections,
        };
      }
      verifyRejections += 1;
      const msg = `Checks failed (${checkRes.failed.join("; ")})`;
      run.tacticalHints.push(`Verification rejected premature completion: ${msg}`);
      run.pushNote("verify", "VERIFY_CHECKS", msg);
      return { retry: true, verifyRejections };
    }
    if (checkRes.items?.length) run.checkItems.push(...checkRes.items);
  }
  if (run.plan.assert?.length && options.evalChecks) {
    const assertRes = await options.evalChecks(run.page, run.plan.assert, {
      sinceTs: run.plan.attempt_started_ts,
      waitMs: run.plan.wait_ms,
    });
    run.throwIfAborted();
    run.page = assertRes.page;
    run.checkItems.push(...assertRes.items);
    if (assertRes.verdict !== "PASS") {
      const outcome = assertRes.verdict === "INCONCLUSIVE" ? CHECK_INCONCLUSIVE : CHECK_FAILED;
      return {
        done: run.finish(outcome, `assertion failed: ${assertRes.failed.join("; ")}`),
        verifyRejections,
      };
    }
  }
  if (run.plan.checkpoints?.length) {
    const final = await runFinalCheckpoints(run, options, verifyRejections);
    if (final.done) return { done: final.done, verifyRejections };
    if (final.retry) {
      run.tacticalHints.push(`Verification rejected premature completion: ${final.retry}`);
      run.pushNote("verify", "CHECKPOINT", final.retry);
      return { retry: true, verifyRejections: final.rejections };
    }
  }
  return { done: finalizeDone(run, state, reason, extra), verifyRejections };
}

function isControlStep(step: PlanStep): boolean {
  return step.action === "assert" || step.action === "checkpoint" || step.action === "stop" || step.action === "branch";
}

function findBlockingStep(steps: PlanStep[], cursor: number): { index: number; step: PlanStep } | null {
  const current = steps[cursor];
  if (!current) return null;
  if (isControlStep(current) || current.checks?.length) {
    return { index: cursor, step: current };
  }
  for (let i = cursor + 1; i < steps.length; i += 1) {
    const step = steps[i];
    if (
      isControlStep(step) ||
      step.action ||
      step.checks?.length ||
      (step.phase_index !== undefined && (current.phase_index === undefined || step.phase_index > current.phase_index))
    ) {
      return { index: i, step };
    }
  }
  return null;
}

/** Evaluates all completion gates before accepting `decision.kind === "done"`. */
export async function runDoneGate(params: {
  run: Attempt;
  state: AgentState;
  options: AgentOptions;
  visCtx: AuxVisualCtx;
  needsVisual: boolean;
  unseenCanvases: number;
  reason: string;
  verifyRejections: number;
}): Promise<DoneGateOutcome> {
  const { run, state, options, visCtx, needsVisual, unseenCanvases, reason } = params;
  const base = await verifyBeforeFinalize({
    run,
    state,
    options,
    reason,
    verifyRejections: params.verifyRejections,
  });
  const verifyRejections = base.verifyRejections;
  if (base.retry) return base;
  if (base.done && base.done.outcome !== "GOAL_REPORTED") return base;

  const av = await runAuxVisualDoneCheck(run, state, visCtx, needsVisual, unseenCanvases, { deferDone: true });
  if (av.done) return { done: av.done, beforePage: av.beforePage, verifyRejections };
  if (av.candidateDone) {
    return {
      done: finalizeDone(run, state, av.candidateDone.reason, av.candidateDone.extra),
      beforePage: av.beforePage,
      verifyRejections,
    };
  }
  if (av.retry) return { retry: true, beforePage: av.beforePage, verifyRejections };
  const vGate = await verifyVisualGoalDone(run, state, unseenCanvases);
  if (!vGate.ok) {
    run.tacticalHints.push(`Visual check rejected premature completion: ${vGate.reason}`);
    run.pushNote("verify", "VISUAL_GATE", vGate.reason ?? "not met");
    return { retry: true, verifyRejections };
  }
  const visualAns = await answerVisualQuestion(run, state, run.page);
  return {
    done: visualAns ? finalizeDone(run, state, reason, { visual: visualAns }) : base.done,
    verifyRejections,
  };
}

/** Runs stall-only `aux_replan` and routes any `done`/`answer` claim through `verifyBeforeFinalize`. */
export async function runReplanWithGate(params: {
  run: Attempt;
  state: AgentState;
  options: AgentOptions;
  replanState: AuxReplanState;
  visCtx: AuxVisualCtx;
  pageUrl: string;
  step: number;
  verifyRejections: number;
}): Promise<DoneGateOutcome> {
  const { run, state, options, replanState, visCtx, pageUrl, step } = params;
  const rep = await runAuxReplanStep(run, state, replanState, visCtx, pageUrl, step, state.noEffectCount, {
    deferDone: true,
  });
  if (rep.done) return { done: rep.done, beforePage: rep.beforePage, verifyRejections: params.verifyRejections };
  if (rep.candidateDone) {
    const gated = await verifyBeforeFinalize({
      run,
      state,
      options,
      reason: rep.candidateDone.reason,
      extra: rep.candidateDone.extra,
      verifyRejections: params.verifyRejections,
    });
    return { ...gated, beforePage: rep.beforePage };
  }
  return { retry: rep.retry, beforePage: rep.beforePage, verifyRejections: params.verifyRejections };
}

/** Attempts Vision/Aux-Vision stuck recovery before returning STUCK, gating any completion claim. */
export async function recoverFromStuck(
  run: Attempt,
  state: AgentState,
  visCtx: AuxVisualCtx,
  reason: string,
  options: AgentOptions = {},
): Promise<{ result?: AgentResult; beforePage?: Page; retry?: true }> {
  const v = await visCtx.vision.recover(run, state, visCtx);
  if (v?.result) return { result: v.result };
  if (v?.beforePage) return { beforePage: v.beforePage, retry: true };
  const av = await runAuxVisualStuck(run, state, visCtx, { deferDone: true });
  if (av.done) return { result: av.done, beforePage: av.beforePage };
  if (av.candidateDone) {
    const gated = await verifyBeforeFinalize({
      run,
      state,
      options,
      reason: av.candidateDone.reason,
      extra: av.candidateDone.extra,
    });
    if (gated.retry) return { beforePage: av.beforePage, retry: true };
    return { result: gated.done, beforePage: av.beforePage };
  }
  if (av.retry) return { beforePage: av.beforePage, retry: true };
  const visualAns = await answerVisualQuestion(run, state, run.page);
  if (visualAns) {
    const gated = await verifyBeforeFinalize({
      run,
      state,
      options,
      reason: "visual_goal_answer",
      extra: { visual: visualAns },
    });
    if (gated.retry) return { retry: true };
    return { result: gated.done };
  }
  return { result: run.finish(STUCK, reason) };
}
