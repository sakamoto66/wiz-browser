/**
 * Completion verification gate for `decision.kind === "done"`:
 * enforces pending `[person]` human gates, inline `checks`, optional Aux Vision check,
 * Jev Vision verification, and visual goal answers before calling `finalizeDone`.
 */

import type { Page } from "../core/types.ts";
import { type Attempt, finalizeDone, pauseForHumanGate } from "./attempt.ts";
import { answerVisualQuestion, verifyVisualGoalDone } from "./auto-visual.ts";
import { type AuxVisualCtx, runAuxVisualDoneCheck } from "./aux-visual.ts";
import { pendingHumanStep } from "./human-gate.ts";
import { type AgentOptions, type AgentResult, STUCK } from "./outcomes.ts";
import type { AgentState } from "./state.ts";

export interface DoneGateOutcome {
  done?: AgentResult;
  retry?: boolean;
  beforePage?: Page;
  verifyRejections: number;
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
  let { verifyRejections } = params;
  const pendingHuman = pendingHumanStep(run.plan);
  if (pendingHuman) {
    return { done: pauseForHumanGate(run, pendingHuman, "playbook_human_done_gate"), verifyRejections };
  }
  if (options.verifyChecks) {
    const check = await options.verifyChecks(run.page);
    run.throwIfAborted();
    if (!check.ok) {
      if (verifyRejections >= 2) {
        return { done: run.finish(STUCK, `verification checks failed: ${check.failed.join("; ")}`), verifyRejections };
      }
      verifyRejections += 1;
      const msg = `Checks failed (${check.failed.join("; ")})`;
      run.tacticalHints.push(`Verification rejected premature completion: ${msg}`);
      run.pushNote("verify", "VERIFY_CHECKS", msg);
      return { retry: true, verifyRejections };
    }
  }
  const av = await runAuxVisualDoneCheck(run, state, visCtx, needsVisual, unseenCanvases);
  if (av.done) return { done: av.done, beforePage: av.beforePage, verifyRejections };
  if (av.retry) return { retry: true, beforePage: av.beforePage, verifyRejections };
  const vGate = await verifyVisualGoalDone(run, state, unseenCanvases);
  if (!vGate.ok) {
    run.tacticalHints.push(`Visual check rejected premature completion: ${vGate.reason}`);
    run.pushNote("verify", "VISUAL_GATE", vGate.reason ?? "not met");
    return { retry: true, verifyRejections };
  }
  const visualAns = await answerVisualQuestion(run, state, run.page);
  return {
    done: finalizeDone(run, state, reason, visualAns ? { visual: visualAns } : {}),
    verifyRejections,
  };
}
