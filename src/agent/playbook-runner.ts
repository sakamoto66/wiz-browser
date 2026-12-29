/**
 * Layer 3 Playbook Step Runner: executes structured Playbook steps deterministically (0 Jev calls)
 * when an observed element matches uniquely, guarantees `NEEDS_HUMAN` pauses on `actor: "human"`
 * (`[person]`) steps, and falls back gracefully to Layer 2 Jev when UI drifts or a step is prose-only.
 */

import * as check from "../check/index.ts";
import type { Recorder } from "../core/metrics.ts";
import type { Action, Page, Plan, PlanStep, PlaybookStepTrace } from "../core/types.ts";
import { validateUploadPath } from "../service/upload-path.ts";
import type { Attempt } from "./attempt.ts";
import { finalizeDone } from "./attempt.ts";
import type { ExecuteChoice } from "./execute.ts";
import { actionSig } from "./facts/diff.ts";
import { pendingHumanStep } from "./human-gate.ts";
import { type Actor, type AgentOptions, type AgentResult, NEEDS_HUMAN, READ_ONLY } from "./outcomes.ts";
import type { AgentState } from "./state.ts";

interface PlaybookStepOutcome {
  handled: boolean;
  /** Immediate terminal outcome (e.g. NEEDS_HUMAN for `[person]` step or READ_ONLY refusal). */
  outcome?: typeof NEEDS_HUMAN | typeof READ_ONLY;
  detail?: string;
  /** Deterministic action to run through `execStep` (fresh + act + blur verify + telemetry). */
  choice?: ExecuteChoice;
  /** True when a `goto` step navigated directly and the loop should re-observe. */
  reobserve?: boolean;
  /** Step index being executed (for advancing cursor & recording trace). */
  stepIndex?: number;
  /** Active step hint injected when falling back to Layer 2 Jev. */
  fallbackHint?: string;
}

const OPERATION_FOR: Record<NonNullable<PlanStep["action"]>, string> = {
  click: "CLICK",
  fill: "FILL",
  select: "SELECT",
  upload: "UPLOAD",
  goto: "GOTO",
};

const norm = (s: unknown): string =>
  String(s ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

function matchesRole(action: Action, role?: string): boolean {
  if (!role) return true;
  const r = norm(role);
  return norm(action.role) === r || norm(action.kind) === r;
}

function matchesWithin(action: Action, within?: string): boolean {
  if (!within) return true;
  const w = norm(within);
  return norm(action.region).includes(w) || norm(action.at).includes(w);
}

/** Finds observed actions matching a structured step's action kind, target label, optional role, and optional within. */
function findStepTargets(actions: Action[], step: PlanStep): Action[] {
  if (!step.action || step.action === "goto" || !step.target) return [];
  const target = norm(step.target);
  const byKind = actions.filter(
    (a) => a.kind === step.action && matchesRole(a, step.role) && matchesWithin(a, step.within),
  );
  const exact = byKind.filter((a) => norm(a.label) === target);
  if (exact.length) return exact;
  return byKind.filter((a) => {
    const label = norm(a.label);
    return label.includes(target) || target.includes(label);
  });
}

/** Evaluates deterministic per-step DOM checks; returns failing check strings (empty = all passed). */
function checkStepExpectations(page: Page, checks?: string[]): string[] {
  if (!checks?.length) return [];
  const failed: string[] = [];
  for (const raw of checks) {
    if (raw.toLowerCase().startsWith("visual:")) continue;
    try {
      const outcome = check.evaluate(page, check.parseExpectation(raw));
      if (outcome.verdict !== "PASS") failed.push(`${raw} (${outcome.verdict})`);
    } catch (error) {
      failed.push(`${raw} (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  return failed;
}

/**
 * Evaluates the current structured Playbook step (at `plan.step_cursor`) before Layer 2 Jev runs.
 * Advances past completed human steps and executes deterministic `goto` / unique-target actions at 0 Jev calls.
 */
async function evaluatePlaybookStep(params: {
  plan: Plan;
  page: Page;
  browser: Actor;
  recorder: Recorder;
  attempt: number;
  refuse: ((action: Action) => string | null) | null;
  traces: PlaybookStepTrace[];
  revertedFillLabels?: ReadonlySet<string>;
}): Promise<PlaybookStepOutcome> {
  const { plan, page, browser, recorder, attempt, refuse, traces, revertedFillLabels } = params;
  const steps = plan.steps;
  if (!steps?.length) return { handled: false };

  let cursor = plan.step_cursor ?? 0;

  // Advance past a `[person]` step that the user just completed via `human_done: true`
  // (including when preceding prose/fallback steps left `step_cursor` behind it).
  if (
    plan.human_step_done_cursor !== undefined &&
    plan.human_step_done_cursor >= cursor &&
    plan.human_step_done_cursor < steps.length &&
    steps[plan.human_step_done_cursor].actor === "human"
  ) {
    const doneIdx = plan.human_step_done_cursor;
    const doneStep = steps[doneIdx];
    traces.push({ index: doneIdx, ...(doneStep.id ? { id: doneStep.id } : {}), what: doneStep.what, mode: "human" });
    plan.human_step_done_cursor = undefined;
    cursor = doneIdx + 1;
    plan.step_cursor = cursor;
  }

  // Advance past a fill step that previously reverted on blur once Jev/stepper reaches its target value.
  while (cursor < steps.length) {
    const candidate = steps[cursor];
    if (candidate.action !== "fill" || !candidate.target || candidate.value === undefined) break;
    const matches = findStepTargets((page.actions ?? []) as Action[], candidate);
    if (matches.length !== 1) break;
    const label = String(matches[0].label ?? "").trim();
    if (!revertedFillLabels?.has(label)) break;
    if (
      String(matches[0].value ?? "").trim() === candidate.value.trim() &&
      checkStepExpectations(page, candidate.checks).length === 0
    ) {
      cursor += 1;
      plan.step_cursor = cursor;
      continue;
    }
    break;
  }

  if (cursor >= steps.length) return { handled: false };

  const step = steps[cursor];
  // 1. Guaranteed human checkpoint (`actor === "human"` / `[person] ...`).
  if (step.actor === "human") {
    plan.awaiting_human_cursor = cursor;
    recorder.event("fast_path", { attempt, rule: "playbook_human", step: cursor, target: step.what });
    return {
      handled: true,
      outcome: NEEDS_HUMAN,
      detail: `Manual step required: ${step.what}`,
      stepIndex: cursor,
    };
  }

  // 2. Deterministic navigation (`action: "goto"`).
  if (step.action === "goto" && step.value && browser.goto) {
    await browser.goto(step.value);
    traces.push({ index: cursor, ...(step.id ? { id: step.id } : {}), what: step.what, mode: "fast_path" });
    plan.step_cursor = cursor + 1;
    recorder.event("fast_path", { attempt, rule: "playbook_goto", step: cursor });
    return { handled: true, reobserve: true, stepIndex: cursor };
  }

  // 3. Deterministic element action (`click` / `fill` / `select` / `upload`) when target matches uniquely.
  if (step.action && step.action !== "goto" && step.target) {
    const actions = (page.actions ?? []) as Action[];
    const matches = findStepTargets(actions, step);
    if (matches.length === 1) {
      const matched = matches[0];
      if (step.action === "fill" && revertedFillLabels?.has(String(matched.label ?? "").trim())) {
        const upcomingHuman = pendingHumanStep(plan);
        const humanNote = upcomingHuman ? ` Stop before manual human step: ${upcomingHuman.step.what}` : "";
        return {
          handled: false,
          stepIndex: cursor,
          fallbackHint: `Current playbook step (${step.what}) reverted on blur; use controls like +/- buttons instead of typing.${humanNote}`,
        };
      }
      const refused = refuse?.(matched) ?? null;
      if (refused) {
        recorder.event("read_only_refused", { attempt, kind: matched.kind, target: matched.label });
        return { handled: true, outcome: READ_ONLY, detail: `read-only: ${refused}`, stepIndex: cursor };
      }
      const needsText = step.action === "fill" || step.action === "select" || step.action === "upload";
      if (!needsText || step.value !== undefined) {
        const safeText =
          step.action === "upload" && step.value !== undefined
            ? validateUploadPath(step.value)
            : needsText
              ? (step.value ?? null)
              : null;
        recorder.event("fast_path", {
          attempt,
          rule: "playbook_step",
          step: cursor,
          action: step.action,
          target: matched.label,
        });
        return {
          handled: true,
          choice: {
            operation: OPERATION_FOR[step.action],
            action: matched,
            text: safeText,
            confidence: 1,
          },
          stepIndex: cursor,
        };
      }
    }
    const reason =
      matches.length === 0
        ? `target "${step.target}" not found`
        : `target "${step.target}" ambiguous (${matches.length} matches)`;
    if (!traces.some((t) => t.index === cursor && t.mode === "jev_fallback")) {
      traces.push({
        index: cursor,
        ...(step.id ? { id: step.id } : {}),
        what: step.what,
        mode: "jev_fallback",
        reason,
      });
    }
    const upcomingHuman = pendingHumanStep(plan);
    const humanNote = upcomingHuman ? ` Stop before manual human step: ${upcomingHuman.step.what}` : "";
    return { handled: false, stepIndex: cursor, fallbackHint: `Current playbook step: ${step.what}.${humanNote}` };
  }

  // 4. Prose-only agent step: hand off to Layer 2 Jev (remaining human steps later still gate execution).
  const upcomingHuman = pendingHumanStep(plan);
  const humanNote = upcomingHuman ? ` Stop before manual human step: ${upcomingHuman.step.what}` : "";
  return { handled: false, stepIndex: cursor, fallbackHint: `Current playbook step: ${step.what}.${humanNote}` };
}

/** High-level loop integration: runs one structured Playbook step (or `[person]` gate) if active. */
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

  const pb = await evaluatePlaybookStep({
    plan: run.plan,
    page: run.page,
    browser: run.browser,
    recorder: run.recorder,
    attempt: run.number,
    refuse,
    traces: run.stepTraces,
    revertedFillLabels: state.revertedFillLabels,
  });
  run.throwIfAborted();
  if (!pb.handled) {
    // All structured / human steps finished: verify checks (if any) and complete at 0 extra Jev calls!
    const cursor = run.plan.step_cursor ?? 0;
    const allStructured = steps.every((s) => Boolean(s.action) || s.actor === "human");
    if (cursor >= steps.length && allStructured) {
      if (!options.verifyChecks) return { done: finalizeDone(run, state, "playbook_completed") };
      const checkRes = await options.verifyChecks(run.page);
      run.throwIfAborted();
      if (checkRes.ok) return { done: finalizeDone(run, state, "playbook_completed") };
      const hint = `Playbook checks failed after final step: ${checkRes.failed.join("; ")}`;
      if (!run.tacticalHints.includes(hint)) run.tacticalHints.push(hint);
      return {};
    }
    if (pb.fallbackHint && !run.tacticalHints.includes(pb.fallbackHint)) run.tacticalHints.push(pb.fallbackHint);
    return {};
  }
  if (pb.outcome) return { done: run.finish(pb.outcome, pb.detail ?? null) };
  if (pb.reobserve) {
    await reobserve();
    return { handled: true };
  }
  if (pb.choice && pb.stepIndex !== undefined) {
    onAttemptedChoice(pb.choice);
    const res = await execStep(pb.choice, actionSig(pb.choice.action), "playbook_fast_path");
    if (res.refusedResult) return { done: res.refusedResult };
    const step = run.plan.steps?.[pb.stepIndex];
    const fillLabel = String(pb.choice.action.label ?? "").trim();
    const blurReverted =
      pb.choice.action.kind === "fill" &&
      !res.progressed &&
      (fillLabel ? state.revertedFillLabels.has(fillLabel) : state.revertedFillLabels.size > 0);
    if (blurReverted) {
      if (step) {
        run.stepTraces.push({
          index: pb.stepIndex,
          ...(step.id ? { id: step.id } : {}),
          what: step.what,
          mode: "jev_fallback",
          reason: "blur revert",
        });
        const hint = `Current playbook step (${step.what}) reverted on blur; use controls like +/- buttons instead of typing.`;
        if (!run.tacticalHints.includes(hint)) run.tacticalHints.push(hint);
      }
      return { handled: true, page: res.page, before: res.before };
    }
    const failed = checkStepExpectations(res.page, step?.checks);
    if (!failed.length) {
      if (step) {
        run.stepTraces.push({
          index: pb.stepIndex,
          ...(step.id ? { id: step.id } : {}),
          what: step.what,
          mode: "fast_path",
        });
      }
      run.plan.step_cursor = pb.stepIndex + 1;
    } else if (step) {
      run.stepTraces.push({
        index: pb.stepIndex,
        ...(step.id ? { id: step.id } : {}),
        what: step.what,
        mode: "jev_fallback",
        reason: `step check failed: ${failed.join("; ")}`,
      });
    }
    return { handled: true, page: res.page, before: res.before };
  }
  return {};
}
