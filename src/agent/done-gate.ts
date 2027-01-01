/**
 * Completion gates that build claims for `complete()` (completion.ts): the shared gate for
 * non-Jev claims, Jev's `goal_done` with its visual check (obligation 7, this path only in
 * stage 2), stall-only `aux_replan`, and stuck recovery. Creating the `GOAL_REPORTED`
 * result itself is `complete()`'s alone.
 */

import type { Page } from "../core/types.ts";
import type { Attempt } from "./attempt.ts";
import { answerVisualQuestion, verifyVisualGoalDone } from "./auto-visual.ts";
import type { AuxReplanState } from "./aux-luna.ts";
import { type AuxVisualCtx, runAuxReplanStep, runAuxVisualDoneCheck, runAuxVisualStuck } from "./aux-visual.ts";
import { complete, type VisualGateOutcome } from "./completion.ts";
import { type AgentOptions, type AgentResult, STUCK } from "./outcomes.ts";
import type { AgentState } from "./state.ts";

export interface DoneGateOutcome {
  done?: AgentResult;
  retry?: boolean;
  beforePage?: Page;
  verifyRejections: number;
}

/**
 * Shared completion gate for non-Jev done claims (`aux_replan`, `aux_visual_read`, `auto_scan`):
 * hands the claim to `complete()`, which enforces the remaining obligations before finishing.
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
  const out = await complete({
    run,
    state,
    options,
    detail: reason,
    extra,
    verifyRejections: params.verifyRejections ?? state.verifyRejections,
  });
  return { done: out.done, retry: out.retry, verifyRejections: out.verifyRejections };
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
  verifyRejections?: number;
}): Promise<DoneGateOutcome> {
  const { run, state, options, visCtx, needsVisual, unseenCanvases, reason } = params;
  const visualGate = async (): Promise<VisualGateOutcome> => {
    const av = await runAuxVisualDoneCheck(run, state, visCtx, needsVisual, unseenCanvases);
    if (av.done) return { done: av.done, beforePage: av.beforePage };
    if (av.candidateDone) {
      return {
        ok: true,
        detail: av.candidateDone.reason,
        extra: av.candidateDone.extra,
        beforePage: av.beforePage,
      };
    }
    if (av.retry) return { retry: true, beforePage: av.beforePage };
    const vGate = await verifyVisualGoalDone(run, state, unseenCanvases);
    if (!vGate.ok) {
      run.tacticalHints.push(`Visual check rejected premature completion: ${vGate.reason}`);
      run.pushNote("verify", "VISUAL_GATE", vGate.reason ?? "not met");
      return { retry: true };
    }
    const visualAns = await answerVisualQuestion(run, state, run.page);
    return visualAns ? { ok: true, extra: { visual: visualAns } } : { ok: true };
  };
  const out = await complete({
    run,
    state,
    options,
    detail: reason,
    verifyRejections: params.verifyRejections ?? state.verifyRejections,
    visualGate,
  });
  return { done: out.done, retry: out.retry, beforePage: out.beforePage, verifyRejections: out.verifyRejections };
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
  verifyRejections?: number;
}): Promise<DoneGateOutcome> {
  const { run, state, options, replanState, visCtx, pageUrl, step } = params;
  const rejections = params.verifyRejections ?? state.verifyRejections;
  const rep = await runAuxReplanStep(run, state, replanState, visCtx, pageUrl, step, state.noEffectCount);
  if (rep.done) return { done: rep.done, beforePage: rep.beforePage, verifyRejections: rejections };
  if (rep.candidateDone) {
    const gated = await verifyBeforeFinalize({
      run,
      state,
      options,
      reason: rep.candidateDone.reason,
      extra: rep.candidateDone.extra,
      verifyRejections: rejections,
    });
    return { ...gated, beforePage: rep.beforePage };
  }
  return { retry: rep.retry, beforePage: rep.beforePage, verifyRejections: rejections };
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
  const av = await runAuxVisualStuck(run, state, visCtx);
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
