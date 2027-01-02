/**
 * Playbook steps that act: `goto`, and a `target`ed click, fill, select or upload run without Jev.
 * Returning `{}` leaves the step to Jev, with a hint.
 */

import type { Action, Page, PlanStep } from "../core/types.ts";
import { validateUploadPath } from "../service/upload-path.ts";
import type { ExecuteChoice } from "./execute.ts";
import { actionSig } from "./facts/diff.ts";
import { CHECK_FAILED, READ_ONLY } from "./outcomes.ts";
import { applyJump, runPostActionChecks, traceBase } from "./playbook-control.ts";
import { addHint, type PlaybookRunParams, type PlaybookStepResult, stepHint } from "./playbook-runner-types.ts";
import { effectiveFallback, findStepTargets, resolveGotoUrl } from "./playbook-step-helpers.ts";

const OPERATION_FOR: Record<"click" | "fill" | "select" | "upload" | "goto", string> = {
  click: "CLICK",
  fill: "FILL",
  select: "SELECT",
  upload: "UPLOAD",
  goto: "GOTO",
};

export interface StepAt {
  params: PlaybookRunParams;
  steps: PlanStep[];
  cursor: number;
  step: PlanStep;
}

function post({ params, steps, cursor, step }: StepAt, beforePage: Page, afterPage: Page, mode: "fast_path") {
  const { run, options, execStep } = params;
  return runPostActionChecks({ run, steps, cursor, step, beforePage, afterPage, mode, options, execStep });
}

export async function runGotoStep(at: StepAt, url: string): Promise<PlaybookStepResult> {
  const { params, cursor, step } = at;
  const { run, reobserve } = params;
  if (run.stepTraces.some((t) => t.index === cursor && t.mode === "jev_fallback")) {
    addHint(run, stepHint(run, step.what));
    return {};
  }
  const beforeGoto = run.page;
  await run.browser.goto?.(resolveGotoUrl(url));
  run.recorder.event("fast_path", { attempt: run.number, rule: "playbook_goto", step: cursor });
  await reobserve();
  return await post(at, beforeGoto, run.page, "fast_path");
}

function addRevertHint({ params, step }: StepAt): void {
  addHint(
    params.run,
    `Current playbook step (${step.what}) reverted on blur; use controls like +/- buttons instead of typing.`,
  );
}

/** Runs the one control the step names. */
async function runMatched(at: StepAt, matched: Action, text: string | null): Promise<PlaybookStepResult> {
  const { params, cursor, step } = at;
  const { run, state, execStep, onAttemptedChoice } = params;
  run.recorder.event("fast_path", {
    attempt: run.number,
    rule: "playbook_step",
    step: cursor,
    action: step.action,
    target: matched.label,
  });
  const choice: ExecuteChoice = {
    operation: OPERATION_FOR[step.action as keyof typeof OPERATION_FOR],
    action: matched,
    text,
    confidence: 1,
    gate: { playbookStep: cursor },
  };
  onAttemptedChoice(choice);
  const made = run.history.length;
  const res = await execStep(choice, actionSig(choice.action), "playbook_fast_path").catch((error: unknown) => {
    // It ran, but the page could not be read: leave the step, or the next call would press it again. A value is typed
    // again instead, since whether the field kept it was not seen.
    if (run.history.length > made && matched.kind !== "fill") {
      run.stepTraces.push({ ...traceBase(cursor, step), mode: "fast_path" });
      applyJump(run.plan, at.steps, cursor, step.next);
    }
    throw error;
  });
  if (res.refusedResult) return { done: res.refusedResult };
  const fillLabel = String(choice.action.label ?? "").trim();
  const blurReverted =
    choice.action.kind === "fill" &&
    !res.progressed &&
    (fillLabel ? state.revertedFillLabels.has(fillLabel) : state.revertedFillLabels.size > 0);
  if (blurReverted) {
    run.stepTraces.push({ ...traceBase(cursor, step), mode: "jev_fallback", reason: "blur revert" });
    addRevertHint(at);
    return { handled: true, page: res.page, before: res.before };
  }
  return await post(at, res.before, res.page, "fast_path");
}

/** The step's target matched no single control: fail under `fallback="none"`, else hand it to Jev. */
function fallBack(at: StepAt, matchCount: number): PlaybookStepResult {
  const { params, cursor, step } = at;
  const { run } = params;
  const reason =
    matchCount === 0
      ? `target "${step.target}" not found`
      : `target "${step.target}" ambiguous (${matchCount} matches)`;
  if (effectiveFallback(run.plan) === "none") {
    run.stepTraces.push({ ...traceBase(cursor, step), mode: "failed", reason: `${reason} (fallback="none")` });
    return { done: run.finish(CHECK_FAILED, `Step "${step.what}" ${reason} (fallback="none")`) };
  }
  if (!run.stepTraces.some((t) => t.index === cursor && t.mode === "jev_fallback")) {
    run.stepTraces.push({ ...traceBase(cursor, step), mode: "jev_fallback", reason });
  }
  addHint(run, stepHint(run, step.what));
  return {};
}

export async function runTargetStep(at: StepAt): Promise<PlaybookStepResult> {
  const { params, step } = at;
  const { run, state, refuse } = params;
  const matches = findStepTargets((run.page.actions ?? []) as Action[], step);
  if (matches.length !== 1) return fallBack(at, matches.length);
  const matched = matches[0];
  if (step.action === "fill" && state.revertedFillLabels?.has(String(matched.label ?? "").trim())) {
    addRevertHint(at);
    return {};
  }
  const refused = refuse?.(matched) ?? null;
  if (refused) {
    run.recorder.event("read_only_refused", { attempt: run.number, kind: matched.kind, target: matched.label });
    return { done: run.finish(READ_ONLY, `read-only: ${refused}`) };
  }
  const needsText = step.action === "fill" || step.action === "select" || step.action === "upload";
  if (needsText && step.value === undefined) return fallBack(at, matches.length);
  const text =
    step.action === "upload" && step.value !== undefined
      ? validateUploadPath(step.value)
      : needsText
        ? (step.value ?? null)
        : null;
  return runMatched(at, matched, text);
}
