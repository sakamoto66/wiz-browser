/** A step's `when` guard: it lets the step run, skips it, or ends the run. */

import type { CheckItemRecord, PlanStep } from "../core/types.ts";
import type { Attempt } from "./attempt.ts";
import { type AgentOptions, CHECK_INCONCLUSIVE } from "./outcomes.ts";
import { traceBase } from "./playbook-control.ts";
import type { PlaybookStepResult } from "./playbook-runner-types.ts";
import { evaluateStepPredicates } from "./playbook-step-helpers.ts";

export async function runWhenGuard(
  run: Attempt,
  cursor: number,
  step: PlanStep,
  options: AgentOptions,
): Promise<{ result?: PlaybookStepResult; items: CheckItemRecord[] }> {
  if (!step.when?.length || step.action === "branch") return { items: [] };
  const whenRes = await evaluateStepPredicates({
    page: run.page,
    checks: step.when,
    options,
    step,
    stepIndex: cursor,
    sinceTs: run.plan.attempt_started_ts,
    shortCircuitOnFail: true,
  });
  run.throwIfAborted();
  run.page = whenRes.page;
  const items = whenRes.items;
  if (whenRes.verdict !== "INCONCLUSIVE" || step.on_inconclusive === "skip") run.settleChecks(step.when, cursor);
  const skip = (reason: string) => {
    run.stepTraces.push({ ...traceBase(cursor, step), mode: "skipped", reason, checks: items });
    run.plan.step_cursor = cursor + 1;
    return { result: { handled: true }, items };
  };
  if (whenRes.verdict === "INCONCLUSIVE") {
    if (step.on_inconclusive === "skip") return skip("when inconclusive (skip)");
    run.checkItems.push(...items);
    run.stepTraces.push({ ...traceBase(cursor, step), mode: "failed", reason: "when inconclusive", checks: items });
    const detail = `Step "${step.what}" when condition inconclusive: ${whenRes.failed.join("; ")}`;
    return { result: { done: run.finish(CHECK_INCONCLUSIVE, detail) }, items };
  }
  return whenRes.verdict === "FAIL" ? skip("when condition false") : { items };
}
