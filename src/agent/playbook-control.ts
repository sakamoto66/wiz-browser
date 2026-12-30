/**
 * Control-step and post-action check helpers for `src/agent/playbook-runner.ts`.
 * Keeps `playbook-runner.ts` compact while enforcing DAG jumps, strict assertions,
 * new-tab switching before post-checks, and human-step post-check re-pausing.
 */

import type { Action, CheckItemRecord, Page, Plan, PlanStep } from "../core/types.ts";
import type { Attempt } from "./attempt.ts";
import { checkpointMessage, effectiveOnFail, finishUnmet } from "./checkpoint.ts";
import { recordWarning } from "./checkpoint-warnings.ts";
import type { ExecuteChoice } from "./execute.ts";
import { actionSig } from "./facts/diff.ts";
import {
  type AgentOptions,
  type AgentResult,
  CHECK_FAILED,
  CHECK_INCONCLUSIVE,
  NEEDS_HUMAN,
  STOP_CONDITION,
} from "./outcomes.ts";
import { evaluateStepPredicates, resolveStepJump } from "./playbook-step-helpers.ts";
import { evaluateGlobalStopIf } from "./stop-if.ts";

export function traceBase(index: number, step: PlanStep) {
  return { index, ...(step.id ? { id: step.id } : {}), what: step.what };
}

function failOutcome(verdict: "FAIL" | "INCONCLUSIVE") {
  return verdict === "INCONCLUSIVE" ? CHECK_INCONCLUSIVE : CHECK_FAILED;
}

export function applyJump(plan: Plan, steps: PlanStep[], fromIdx: number, target?: string): "next" | "$done" | "$stop" {
  const dest = resolveStepJump(steps, target, fromIdx);
  if (dest === "$done") {
    plan.step_cursor = steps.length;
    return "$done";
  }
  if (dest === "$stop") return "$stop";
  plan.step_cursor = dest;
  return "next";
}

export function stopForStep(
  run: Attempt,
  stepIndex: number,
  step: PlanStep,
  matched: CheckItemRecord[] = [],
): AgentResult {
  const reason = step.reason ?? `Stop step reached: ${step.what}`;
  run.plan.awaiting_stop_cursor = stepIndex;
  run.stoppedBy = {
    source: "step_stop",
    ...(step.id ? { step_id: step.id } : {}),
    step_index: stepIndex,
    reason,
    matched,
  };
  run.stepTraces.push({
    ...traceBase(stepIndex, step),
    mode: "stop",
    reason,
    ...(matched.length ? { checks: matched } : {}),
  });
  run.recorder.event("stop_step", {
    attempt: run.number,
    step: stepIndex,
    step_id: step.id ?? null,
    reason,
  });
  run.pushNote("stop_if", "STOP_STEP", reason, false);
  return run.finish(STOP_CONDITION, reason);
}

/** Switches to a newly opened tab (if `currTabs > prevTabs`) before post-action checks evaluate. */
async function switchToNewTabIfOpened(
  before: Page,
  after: Page,
  execStep: (
    choice: ExecuteChoice,
    sig: string,
    by: string,
  ) => Promise<{ refusedResult?: AgentResult; page: Page; before: Page; progressed: boolean }>,
): Promise<Page> {
  const prevTabs = before?.tabs?.count ?? 1;
  const currTabs = after?.tabs?.count ?? 1;
  if (currTabs <= prevTabs) return after;
  const actions = (after.actions ?? []) as Action[];
  const tabActions = actions.filter((a) => a.kind === "tab");
  const newest = tabActions.find((a) => a.tab === currTabs) ?? tabActions[0];
  if (!newest) return after;
  const switched = await execStep(
    { operation: "TAB", action: newest, text: null, confidence: 1 },
    actionSig(newest),
    "new_tab_switch",
  );
  return switched.refusedResult ? after : switched.page;
}

/** Validates post-checks on a just-resumed `[person]` step; re-pauses as `NEEDS_HUMAN` if unmet. */
export async function handleHumanResumeChecks(
  run: Attempt,
  steps: PlanStep[],
  cursor: number,
  options: AgentOptions,
): Promise<{ done?: AgentResult; handled?: boolean; cursor: number; explicitDone?: boolean }> {
  const humanStep = steps[cursor];
  const chk = await evaluateStepPredicates({
    page: run.page,
    checks: humanStep.checks ?? [],
    options,
    step: humanStep,
    stepIndex: cursor,
    sinceTs: run.plan.attempt_started_ts,
    waitMs: humanStep.wait_ms ?? run.plan.wait_ms,
  });
  run.throwIfAborted();
  run.page = chk.page;
  run.checkItems.push(...chk.items);
  if (chk.verdict !== "PASS") {
    run.plan.human_step_done_cursor = undefined;
    run.plan.awaiting_human_cursor = cursor;
    return {
      done: run.finish(NEEDS_HUMAN, `Manual step "${humanStep.what}" checks not met: ${chk.failed.join("; ")}`),
      cursor,
    };
  }
  run.stepTraces.push({ ...traceBase(cursor, humanStep), mode: "human", checks: chk.items });
  run.plan.human_step_done_cursor = undefined;
  const jump = applyJump(run.plan, steps, cursor, humanStep.next);
  if (jump === "$stop") return { done: stopForStep(run, cursor, humanStep), cursor };
  const nextCursor = run.plan.step_cursor ?? cursor + 1;
  return {
    handled: jump !== "$done" && nextCursor < steps.length,
    cursor: nextCursor,
    explicitDone: jump === "$done",
  };
}

/** Handles `action = "branch"` and `action = "assert"` control steps (0-Jev). */
export async function runControlStep(
  run: Attempt,
  steps: PlanStep[],
  cursor: number,
  step: PlanStep,
  options: AgentOptions,
): Promise<{ done?: AgentResult; handled: boolean }> {
  if (step.action === "branch") {
    const branchRes = await evaluateStepPredicates({
      page: run.page,
      checks: step.when ?? [],
      options,
      step,
      stepIndex: cursor,
      sinceTs: run.plan.attempt_started_ts,
      shortCircuitOnFail: true,
    });
    run.throwIfAborted();
    run.page = branchRes.page;
    run.checkItems.push(...branchRes.items);
    if (branchRes.verdict === "INCONCLUSIVE" && step.on_inconclusive !== "skip") {
      run.stepTraces.push({
        ...traceBase(cursor, step),
        mode: "failed",
        reason: "branch condition inconclusive",
        checks: branchRes.items,
      });
      return {
        done: run.finish(
          CHECK_INCONCLUSIVE,
          `Branch "${step.what}" condition inconclusive: ${branchRes.failed.join("; ")}`,
        ),
        handled: true,
      };
    }
    const target = branchRes.verdict === "PASS" ? step.then_goto : step.else_goto;
    const label = target ?? (cursor + 1 < steps.length ? (steps[cursor + 1].id ?? `#${cursor + 2}`) : "$done");
    run.stepTraces.push({ ...traceBase(cursor, step), mode: "branch", branch_to: label, checks: branchRes.items });
    const jump = applyJump(run.plan, steps, cursor, target);
    if (jump === "$stop") return { done: stopForStep(run, cursor, step, branchRes.items), handled: true };
    return { handled: true };
  }

  const chk = await evaluateStepPredicates({
    page: run.page,
    checks: step.checks ?? [],
    options,
    step,
    stepIndex: cursor,
    sinceTs: run.plan.attempt_started_ts,
    waitMs: step.wait_ms ?? run.plan.wait_ms,
  });
  run.throwIfAborted();
  run.page = chk.page;
  run.checkItems.push(...chk.items);
  const ev = { attempt: run.number, step: cursor, step_id: step.id ?? null, verdict: chk.verdict, checks: step.checks };
  run.recorder.event("assert", ev);
  if (chk.verdict !== "PASS") {
    const trace = { ...traceBase(cursor, step), mode: "assert" as const, checks: chk.items };
    if (step.action !== "checkpoint") {
      run.stepTraces.push({ ...trace, reason: chk.failed.join("; ") });
      return {
        done: run.finish(failOutcome(chk.verdict), `Assert step "${step.what}" failed: ${chk.failed.join("; ")}`),
        handled: true,
      };
    }
    const message = checkpointMessage(step.reason, chk.failed, step.what);
    const onFail = effectiveOnFail(run, step.on_fail ?? "stop");
    if (onFail === "continue_work") {
      if (!run.tacticalHints.includes(message)) run.tacticalHints.push(message);
      return { handled: false };
    }
    run.stepTraces.push({ ...trace, reason: message });
    if (onFail !== "warn") return { done: finishUnmet(run, onFail, chk.verdict, message), handled: true };
    recordWarning(run.plan, `step:${cursor}`, chk.verdict, message);
  } else {
    run.stepTraces.push({ ...traceBase(cursor, step), mode: "assert", checks: chk.items });
  }
  const jump = applyJump(run.plan, steps, cursor, step.next);
  if (jump === "$stop") return { done: stopForStep(run, cursor, step, chk.items), handled: true };
  return { handled: true };
}

/** Switches to a newly opened tab, checks global `stop_if`, then runs strict step post-checks. */
export async function runPostActionChecks(params: {
  run: Attempt;
  steps: PlanStep[];
  cursor: number;
  step: PlanStep;
  stepStartedTs: number;
  beforePage: Page;
  afterPage: Page;
  mode: "fast_path" | "jev_fallback";
  options: AgentOptions;
  execStep: (
    choice: ExecuteChoice,
    sig: string,
    by: string,
  ) => Promise<{ refusedResult?: AgentResult; page: Page; before: Page; progressed: boolean }>;
}): Promise<{ done?: AgentResult; handled: boolean; page: Page; before: Page }> {
  const { run, steps, cursor, step, stepStartedTs, beforePage, afterPage, mode, options, execStep } = params;
  // The next press is judged against run.page: left on the pre-click page, a tab switch finds no tabs there.
  run.page = afterPage;
  const activePage = await switchToNewTabIfOpened(beforePage, afterPage, execStep);
  run.page = activePage;
  run.onChange(activePage);

  const stopOut = await evaluateGlobalStopIf(run, options, "post_action");
  if (stopOut.done) return { done: stopOut.done, handled: true, page: stopOut.page, before: beforePage };

  if (!step.checks?.length) {
    run.stepTraces.push({ ...traceBase(cursor, step), mode });
    const jump = applyJump(run.plan, steps, cursor, step.next);
    if (jump === "$stop")
      return { done: stopForStep(run, cursor, step), handled: true, page: run.page, before: beforePage };
    return { handled: true, page: run.page, before: beforePage };
  }

  const chk = await evaluateStepPredicates({
    page: run.page,
    checks: step.checks,
    options,
    step,
    stepIndex: cursor,
    sinceTs: stepStartedTs,
    waitMs: step.wait_ms ?? run.plan.wait_ms,
  });
  run.throwIfAborted();
  run.page = chk.page;
  run.checkItems.push(...chk.items);
  if (chk.verdict !== "PASS") {
    run.plan.failed_post_check_cursor = cursor;
    run.stepTraces.push({
      ...traceBase(cursor, step),
      mode: "failed",
      reason: `step check failed: ${chk.failed.join("; ")}`,
      checks: chk.items,
    });
    return {
      done: run.finish(failOutcome(chk.verdict), `Step "${step.what}" check failed: ${chk.failed.join("; ")}`),
      handled: true,
      page: run.page,
      before: beforePage,
    };
  }
  run.stepTraces.push({ ...traceBase(cursor, step), mode, checks: chk.items });
  const jump = applyJump(run.plan, steps, cursor, step.next);
  if (jump === "$stop")
    return { done: stopForStep(run, cursor, step, chk.items), handled: true, page: run.page, before: beforePage };
  return { handled: true, page: run.page, before: beforePage };
}
