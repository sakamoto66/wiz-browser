/** The end of a structured Playbook: its final conditions, once all steps have completed. */

import type { PlanStep } from "../core/types.ts";
import type { Attempt } from "./attempt.ts";
import { complete } from "./completion.ts";
import type { AgentOptions, AgentResult } from "./outcomes.ts";
import type { AgentState } from "./state.ts";

/** Runs the final checkpoints once all structured steps have completed. */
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
  const allPhasesDone = steps.every((s) => s.phase_index !== undefined) && !run.plan.checkpoints?.length;
  if (!explicitDone && !allStructured && !allPhasesDone) return {};

  // The checkpoints still judge with a fresh rejection count here, as before: this is the
  // runner reaching the end, not a claim being refused, so a retry does not count against
  // the shared refusals — a claim sent back to work comes back through the done gate, which
  // is what counts them.
  const rejectionsBefore = state.verifyRejections;
  const out = await complete({
    run,
    state,
    options,
    detail: "playbook_completed",
    verifyRejections: 0,
  });
  if (out.retry) {
    state.verifyRejections = rejectionsBefore;
    return {};
  }
  return { done: out.done };
}
