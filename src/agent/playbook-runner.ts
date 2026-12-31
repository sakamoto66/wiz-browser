/**
 * Layer 3 Playbook Step Runner: executes structured Playbook / phase steps deterministically (0 Jev calls),
 * enforces `when` guards, `checkpoint`/`stop`/`branch` control steps, `fallback="none"`, and double-execution prevention.
 */

import type { Attempt } from "./attempt.ts";
import { NEEDS_HUMAN } from "./outcomes.ts";
import { runGotoStep, runTargetStep } from "./playbook-actions.ts";
import { runControlStep, stopForStep } from "./playbook-control.ts";
import { finishAllPlaybookSteps } from "./playbook-finish.ts";
import { addHint, type PlaybookRunParams, type PlaybookStepResult, stepHint } from "./playbook-runner-types.ts";
import { advanceCompletedSteps } from "./playbook-step-helpers.ts";
import { runWhenGuard } from "./playbook-when.ts";

const CONTROL = new Set(["stop", "branch", "checkpoint"]);

/** High-level loop integration: runs one structured Playbook / phase step if active. */
export async function runPlaybookStepIfReady(params: PlaybookRunParams): Promise<PlaybookStepResult> {
  const { run, state, options } = params;
  const steps = run.plan.steps;
  if (!steps?.length) return {};

  const advanced = advanceCompletedSteps(run.plan, run.page, run.stepTraces, state.revertedFillLabels);
  if (advanced.stoppedStep) {
    return { done: stopForStep(run, advanced.stoppedStep.index, advanced.stoppedStep.step) };
  }
  const cursor = advanced.cursor;
  const explicitDone = Boolean(advanced.explicitDone);

  if (cursor >= steps.length) {
    return await finishAllPlaybookSteps(run, state, steps, options, explicitDone);
  }

  const step = steps[cursor];
  // This step ran and stopped by its `next`: without `resume_stop` it stops again, and what it pressed is not repeated.
  if (run.plan.awaiting_stop_cursor === cursor && !CONTROL.has(step.action ?? "")) {
    return { done: stopForStep(run, cursor, step) };
  }
  // A checkpoint judges what the acting step before it did, so it keeps that step's start.
  if (step.action !== "checkpoint") run.plan.step_started_ts = Date.now();

  const when = await runWhenGuard(run, cursor, step, options);
  if (when.result) return when.result;

  if (step.action === "stop") return { done: stopForStep(run, cursor, step, when.items) };
  if (step.action === "branch" || step.action === "checkpoint") {
    const control = await runControlStep(run, steps, cursor, step, options);
    // An unmet `continue_work` checkpoint leaves the step current and lets Jev act.
    return control.handled ? control : {};
  }
  if (step.actor === "human") return awaitPerson(run, cursor, step.what);

  const at = { params, steps, cursor, step };
  if (step.action === "goto" && step.value && run.browser.goto) return runGotoStep(at, step.value);
  if (step.action && step.action !== "goto" && step.target) return runTargetStep(at);

  addHint(run, stepHint(run, step.what));
  return {};
}

function awaitPerson(run: Attempt, cursor: number, what: string): PlaybookStepResult {
  run.plan.awaiting_human_cursor = cursor;
  run.recorder.event("fast_path", { attempt: run.number, rule: "playbook_human", step: cursor, target: what });
  return { done: run.finish(NEEDS_HUMAN, `Manual step required: ${what}`) };
}
