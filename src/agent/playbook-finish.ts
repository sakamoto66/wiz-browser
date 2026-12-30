/** The end of a structured Playbook: its final conditions, once all steps have completed. */

import type { PlanStep } from "../core/types.ts";
import { type Attempt, finalizeDone } from "./attempt.ts";
import { runFinalCheckpoints } from "./checkpoint.ts";
import { type AgentOptions, type AgentResult, CHECK_FAILED, CHECK_INCONCLUSIVE } from "./outcomes.ts";
import { failOutcome } from "./playbook-control.ts";
import type { AgentState } from "./state.ts";

/** Runs strict final `checks` / `assert` once all structured steps have completed. */
export async function finishAllPlaybookSteps(
  run: Attempt,
  state: AgentState,
  steps: PlanStep[],
  options: AgentOptions,
  explicitDone = false,
): Promise<{ done?: AgentResult }> {
  const allStructured = steps.every(
    (s) =>
      Boolean(s.action) ||
      s.actor === "human" ||
      run.stepTraces.some((t) => t.id && s.id && t.id === s.id && t.mode === "skipped"),
  );
  const allPhasesDone = steps.every((s) => s.phase_index !== undefined) && !run.plan.checks?.length;
  if (!explicitDone && !allStructured && !allPhasesDone) return {};

  if (run.plan.checks?.length) {
    if (options.evalChecks) {
      const res = await options.evalChecks(run.page, run.plan.checks, {
        sinceTs: run.plan.attempt_started_ts,
        waitMs: run.plan.wait_ms,
      });
      run.throwIfAborted();
      run.page = res.page;
      run.checkItems.push(...res.items);
      if (res.verdict !== "PASS") {
        return {
          done: run.finish(
            failOutcome(res.verdict),
            `Playbook checks failed after final step: ${res.failed.join("; ")}`,
          ),
        };
      }
    } else if (options.verifyChecks) {
      const res = await options.verifyChecks(run.page, { sinceTs: run.plan.attempt_started_ts });
      run.throwIfAborted();
      if (res.items?.length) run.checkItems.push(...res.items);
      if (!res.ok) {
        return {
          done: run.finish(
            res.inconclusive ? CHECK_INCONCLUSIVE : CHECK_FAILED,
            `Playbook checks failed after final step: ${res.failed.join("; ")}`,
          ),
        };
      }
    }
  }
  if (run.plan.assert?.length && options.evalChecks) {
    const res = await options.evalChecks(run.page, run.plan.assert, {
      sinceTs: run.plan.attempt_started_ts,
      waitMs: run.plan.wait_ms,
    });
    run.throwIfAborted();
    run.page = res.page;
    run.checkItems.push(...res.items);
    if (res.verdict !== "PASS") {
      return { done: run.finish(failOutcome(res.verdict), `assertion failed: ${res.failed.join("; ")}`) };
    }
  }
  if (run.plan.checkpoints?.length) {
    const final = await runFinalCheckpoints(run, options, 0);
    if (final.done) return { done: final.done };
    // Not met yet and Jev may work on: its DONE comes back through the done gate, which counts the refusals.
    if (final.retry) {
      if (!run.tacticalHints.includes(final.retry)) run.tacticalHints.push(final.retry);
      return {};
    }
  }
  return { done: finalizeDone(run, state, "playbook_completed") };
}
