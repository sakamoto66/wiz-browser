/**
 * `checkpoint`: expected conditions, what to do when they do not hold (`on_fail`), and the author's message (`reason`).
 * Used by `action = "checkpoint"` steps and by the final checkpoints of `browser_do(checkpoints)`.
 */

import type { CheckItemRecord, CheckVerdict, OnFail, Page } from "../core/types.ts";
import { isFinalizingClick } from "./action-risk.ts";
import { type Attempt, finalizeDone } from "./attempt.ts";
import { recordWarning } from "./checkpoint-warnings.ts";
import { pendingHumanStep } from "./human-gate.ts";
import { type AgentOptions, type AgentResult, CHECK_FAILED, CHECK_INCONCLUSIVE, NEEDS_HUMAN } from "./outcomes.ts";
import { evaluateStepPredicates } from "./playbook-step-helpers.ts";
import type { AgentState } from "./state.ts";

const MAX_FINAL_RETRIES = 2;

/** True once this attempt pressed a control that looks like it commits (by its label, so some are missed). */
function committed(run: Attempt): boolean {
  return run.history.some(
    (h) => h.attempt === run.number && isFinalizingClick({ kind: h.kind, label: String(h.action ?? "") }),
  );
}

/**
 * The action that applies. Letting Jev work on after a commit could press it a second time, and an e2e run that
 * passes on a second try hides the defect, so both turn `continue_work` into `stop`.
 */
export function effectiveOnFail(run: Attempt, onFail: OnFail): OnFail {
  if (onFail !== "continue_work") return onFail;
  return run.plan.playbook_kind === "e2e" || committed(run) ? "stop" : "continue_work";
}

export function checkpointMessage(reason: string | undefined, failed: string[], what?: string): string {
  const detail = failed.join("; ");
  if (reason) return `${reason} (${detail})`;
  return `checkpoint ${what ? `"${what}" ` : ""}failed: ${detail}`;
}

/** Ends the run for an unmet checkpoint whose action is `stop` or `human`. */
export function finishUnmet(run: Attempt, onFail: OnFail, verdict: CheckVerdict, message: string): AgentResult {
  if (onFail === "human") return run.finish(NEEDS_HUMAN, message);
  return run.finish(verdict === "INCONCLUSIVE" ? CHECK_INCONCLUSIVE : CHECK_FAILED, message);
}

export interface FinalCheckpointResult {
  done?: AgentResult;
  /** Set when Jev is to work on: what it is told. */
  retry?: string;
  rejections: number;
}

/** Judges the final checkpoints. `rejections` counts the completions already sent back to Jev. */
export async function runFinalCheckpoints(
  run: Attempt,
  options: AgentOptions,
  rejections: number,
): Promise<FinalCheckpointResult> {
  const checkpoints = run.plan.checkpoints ?? [];
  const passed: CheckItemRecord[] = [];
  for (let i = 0; i < checkpoints.length; i += 1) {
    const { expect, on_fail, reason } = checkpoints[i];
    const res = await evaluateStepPredicates({
      page: run.page,
      checks: expect,
      options,
      stepIndex: 0,
      sinceTs: run.plan.attempt_started_ts,
      waitMs: run.plan.wait_ms,
    });
    run.throwIfAborted();
    run.page = res.page as Page;
    // A final condition is the playbook's, not a step's: regression records key it by the condition alone.
    const items = res.items.map(({ step_index: _index, ...item }) => item);
    if (res.verdict === "PASS") {
      passed.push(...items);
      continue;
    }
    const message = checkpointMessage(reason, res.failed);
    const action = effectiveOnFail(run, on_fail);
    if (action === "continue_work" && rejections < MAX_FINAL_RETRIES) {
      return { retry: message, rejections: rejections + 1 };
    }
    run.checkItems.push(...items);
    if (action === "warn") {
      recordWarning(run.plan, `final:${i}`, res.verdict, message);
      continue;
    }
    run.checkItems.push(...passed);
    return { done: finishUnmet(run, action, res.verdict, message), rejections };
  }
  run.checkItems.push(...passed);
  return { rejections };
}

/**
 * A finish decided outside the done gate (a goal's stop text, a list scan) still judges the final checkpoints.
 * Null when Jev is to work on.
 */
export async function finishIfMet(
  run: Attempt,
  state: AgentState,
  options: AgentOptions,
  detail: string | null,
  extra: Partial<AgentResult> = {},
): Promise<AgentResult | null> {
  if (run.plan.checkpoints?.length && !pendingHumanStep(run.plan)) {
    const final = await runFinalCheckpoints(run, options, state.finishRejections);
    if (final.done) return final.done;
    if (final.retry) {
      state.finishRejections = final.rejections;
      run.tacticalHints.push(`Verification rejected premature completion: ${final.retry}`);
      run.pushNote("verify", "CHECKPOINT", final.retry);
      return null;
    }
  }
  return finalizeDone(run, state, detail, extra);
}
