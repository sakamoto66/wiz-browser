/**
 * Layer 3 Playbook Step Runner: executes structured Playbook / phase steps deterministically (0 Jev calls),
 * enforces `when` guards, `assert`/`stop`/`branch` control steps, `fallback="none"`, and double-execution prevention.
 */

import type { Action, CheckItemRecord, Page } from "../core/types.ts";
import { validateUploadPath } from "../service/upload-path.ts";
import type { Attempt } from "./attempt.ts";
import type { ExecuteChoice } from "./execute.ts";
import { actionSig } from "./facts/diff.ts";
import { pendingHumanStep } from "./human-gate.ts";
import {
  type AgentOptions,
  type AgentResult,
  CHECK_FAILED,
  CHECK_INCONCLUSIVE,
  NEEDS_HUMAN,
  READ_ONLY,
} from "./outcomes.ts";
import {
  applyJump,
  handleHumanResumeChecks,
  runControlStep,
  runPostActionChecks,
  stopForStep,
  traceBase,
} from "./playbook-control.ts";
import { finishAllPlaybookSteps } from "./playbook-finish.ts";
import {
  advanceCompletedSteps,
  effectiveFallback,
  evaluateStepPredicates,
  findStepTargets,
  resolveGotoUrl,
} from "./playbook-step-helpers.ts";
import type { AgentState } from "./state.ts";

const OPERATION_FOR: Record<"click" | "fill" | "select" | "upload" | "goto", string> = {
  click: "CLICK",
  fill: "FILL",
  select: "SELECT",
  upload: "UPLOAD",
  goto: "GOTO",
};

function addHint(run: Attempt, text: string): void {
  if (!run.tacticalHints.includes(text)) run.tacticalHints.push(text);
}

function stepHint(run: Attempt, what: string): string {
  const upcomingHuman = pendingHumanStep(run.plan);
  const humanNote = upcomingHuman ? ` Stop before manual human step: ${upcomingHuman.step.what}` : "";
  return `Current playbook step: ${what}.${humanNote}`;
}

/** High-level loop integration: runs one structured Playbook / phase step if active. */
export async function runPlaybookStepIfReady(params: {
  run: Attempt;
  state: AgentState;
  options: AgentOptions;
  refuse: ((action: Action) => string | null) | null;
  reobserve: () => Promise<void>;
  execStep: (
    choice: ExecuteChoice,
    sig: string,
    by: string,
  ) => Promise<{ refusedResult?: AgentResult; page: Page; before: Page; progressed: boolean }>;
  onAttemptedChoice: (choice: ExecuteChoice) => void;
}): Promise<{ done?: AgentResult; handled?: boolean; page?: Page; before?: Page }> {
  const { run, state, options, refuse, reobserve, execStep, onAttemptedChoice } = params;
  const steps = run.plan.steps;
  if (!steps?.length) return {};

  if (run.plan.failed_post_check_cursor !== undefined) {
    const failedIdx = run.plan.failed_post_check_cursor;
    const failedStep = steps[failedIdx];
    return {
      done: run.finish(
        CHECK_FAILED,
        `Step #${failedIdx + 1}${failedStep?.id ? ` (${failedStep.id})` : ""} already executed and failed its post-check; restart: true is required to rerun.`,
      ),
    };
  }

  const advanced = advanceCompletedSteps(run.plan, run.page, run.stepTraces, state.revertedFillLabels);
  if (advanced.stoppedStep) {
    return { done: stopForStep(run, advanced.stoppedStep.index, advanced.stoppedStep.step) };
  }
  let cursor = advanced.cursor;
  let explicitDone = Boolean(advanced.explicitDone);

  if (
    run.plan.human_step_done_cursor !== undefined &&
    run.plan.human_step_done_cursor >= cursor &&
    run.plan.human_step_done_cursor < steps.length &&
    steps[run.plan.human_step_done_cursor].actor === "human" &&
    steps[run.plan.human_step_done_cursor].checks?.length
  ) {
    const resumed = await handleHumanResumeChecks(run, steps, run.plan.human_step_done_cursor, options);
    if (resumed.done || resumed.handled) return { done: resumed.done, handled: resumed.handled };
    cursor = resumed.cursor;
    explicitDone = Boolean(resumed.explicitDone);
  }

  if (cursor >= steps.length) {
    return await finishAllPlaybookSteps(run, state, steps, options, explicitDone);
  }

  const step = steps[cursor];
  const stepStartedTs = Date.now();
  run.plan.step_started_ts = stepStartedTs;

  let whenItems: CheckItemRecord[] = [];
  if (step.when?.length && step.action !== "branch") {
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
    whenItems = whenRes.items;
    if (whenRes.verdict === "INCONCLUSIVE") {
      if (step.on_inconclusive === "skip") {
        run.stepTraces.push({
          ...traceBase(cursor, step),
          mode: "skipped",
          reason: "when inconclusive (skip)",
          checks: whenItems,
        });
        run.plan.step_cursor = cursor + 1;
        return { handled: true };
      }
      run.checkItems.push(...whenItems);
      run.stepTraces.push({
        ...traceBase(cursor, step),
        mode: "failed",
        reason: "when inconclusive",
        checks: whenItems,
      });
      return {
        done: run.finish(
          CHECK_INCONCLUSIVE,
          `Step "${step.what}" when condition inconclusive: ${whenRes.failed.join("; ")}`,
        ),
      };
    }
    if (whenRes.verdict === "FAIL") {
      run.stepTraces.push({
        ...traceBase(cursor, step),
        mode: "skipped",
        reason: "when condition false",
        checks: whenItems,
      });
      run.plan.step_cursor = cursor + 1;
      return { handled: true };
    }
  }

  if (step.action === "stop") return { done: stopForStep(run, cursor, step, whenItems) };
  if (step.action === "branch" || step.action === "assert" || step.action === "checkpoint") {
    const control = await runControlStep(run, steps, cursor, step, options);
    // An unmet `continue_work` checkpoint leaves the step current and lets Jev act.
    return control.handled ? control : {};
  }
  if (step.actor === "human") {
    run.plan.awaiting_human_cursor = cursor;
    run.recorder.event("fast_path", { attempt: run.number, rule: "playbook_human", step: cursor, target: step.what });
    return { done: run.finish(NEEDS_HUMAN, `Manual step required: ${step.what}`) };
  }

  const post = (beforePage: Page, afterPage: Page, mode: "fast_path" | "jev_fallback") =>
    runPostActionChecks({ run, steps, cursor, step, stepStartedTs, beforePage, afterPage, mode, options, execStep });

  if (step.action === "goto" && step.value && run.browser.goto) {
    if (run.stepTraces.some((t) => t.index === cursor && t.mode === "jev_fallback")) {
      addHint(run, stepHint(run, step.what));
      return {};
    }
    const beforeGoto = run.page;
    await run.browser.goto(resolveGotoUrl(step.value));
    run.recorder.event("fast_path", { attempt: run.number, rule: "playbook_goto", step: cursor });
    await reobserve();
    return await post(beforeGoto, run.page, "fast_path");
  }

  if (step.action && step.action !== "goto" && step.target) {
    const matches = findStepTargets((run.page.actions ?? []) as Action[], step);
    if (matches.length === 1) {
      const matched = matches[0];
      if (step.action === "fill" && state.revertedFillLabels?.has(String(matched.label ?? "").trim())) {
        addHint(
          run,
          `Current playbook step (${step.what}) reverted on blur; use controls like +/- buttons instead of typing.`,
        );
        return {};
      }
      const refused = refuse?.(matched) ?? null;
      if (refused) {
        run.recorder.event("read_only_refused", { attempt: run.number, kind: matched.kind, target: matched.label });
        return { done: run.finish(READ_ONLY, `read-only: ${refused}`) };
      }
      const needsText = step.action === "fill" || step.action === "select" || step.action === "upload";
      if (!needsText || step.value !== undefined) {
        const safeText =
          step.action === "upload" && step.value !== undefined
            ? validateUploadPath(step.value)
            : needsText
              ? (step.value ?? null)
              : null;
        run.recorder.event("fast_path", {
          attempt: run.number,
          rule: "playbook_step",
          step: cursor,
          action: step.action,
          target: matched.label,
        });
        const choice: ExecuteChoice = {
          operation: OPERATION_FOR[step.action],
          action: matched,
          text: safeText,
          confidence: 1,
        };
        onAttemptedChoice(choice);
        const res = await execStep(choice, actionSig(choice.action), "playbook_fast_path");
        if (res.refusedResult) return { done: res.refusedResult };
        const fillLabel = String(choice.action.label ?? "").trim();
        const blurReverted =
          choice.action.kind === "fill" &&
          !res.progressed &&
          (fillLabel ? state.revertedFillLabels.has(fillLabel) : state.revertedFillLabels.size > 0);
        if (blurReverted) {
          run.stepTraces.push({ ...traceBase(cursor, step), mode: "jev_fallback", reason: "blur revert" });
          addHint(
            run,
            `Current playbook step (${step.what}) reverted on blur; use controls like +/- buttons instead of typing.`,
          );
          return { handled: true, page: res.page, before: res.before };
        }
        return await post(res.before, res.page, "fast_path");
      }
    }
    const reason =
      matches.length === 0
        ? `target "${step.target}" not found`
        : `target "${step.target}" ambiguous (${matches.length} matches)`;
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

  if (step.checks?.length) {
    const chk = await evaluateStepPredicates({
      page: run.page,
      checks: step.checks,
      options,
      step,
      stepIndex: cursor,
      sinceTs: run.plan.attempt_started_ts,
      shortCircuitOnFail: true,
    });
    run.throwIfAborted();
    run.page = chk.page;
    if (chk.verdict === "PASS") {
      run.checkItems.push(...chk.items);
      run.stepTraces.push({ ...traceBase(cursor, step), mode: "fast_path", checks: chk.items });
      const jump = applyJump(run.plan, steps, cursor, step.next);
      if (jump === "$stop") return { done: stopForStep(run, cursor, step, chk.items) };
      return { handled: true };
    }
  }

  addHint(run, stepHint(run, step.what));
  return {};
}
