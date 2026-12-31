/**
 * Pure helpers for Playbook Fast-Path step targeting (`select` value matching),
 * `goto` URL resolution / scheme validation, DAG jump resolution, and unified per-step check evaluation.
 */

import * as check from "../check/index.ts";
import { CliExit } from "../commands/context.ts";
import type { Action, CheckItemRecord, CheckVerdict, Page, Plan, PlanStep, PlaybookStepTrace } from "../core/types.ts";
import { resolvePlaybookUrl } from "../storage/playbook.ts";
import type { AgentOptions } from "./outcomes.ts";

const ALLOWED_GOTO_SCHEMES = new Set(["http:", "https:", "file:"]);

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

function splitSelectLabel(label: string): { field: string; option: string } {
  const sep = label.indexOf(" → ");
  if (sep < 0) return { field: label, option: "" };
  return { field: label.slice(0, sep), option: label.slice(sep + 3) };
}

function selectActionsForTarget(actions: Action[], step: PlanStep): Action[] {
  if (!step.target) return [];
  const target = norm(step.target);
  const byKind = actions.filter(
    (a) => a.kind === "select" && matchesRole(a, step.role) && matchesWithin(a, step.within),
  );
  const exact = byKind.filter((a) => {
    const rawLabel = String(a.label ?? "");
    const { field } = splitSelectLabel(rawLabel);
    return norm(field) === target || norm(rawLabel) === target;
  });
  if (exact.length) return exact;
  return byKind.filter((a) => {
    const rawLabel = String(a.label ?? "");
    const { field } = splitSelectLabel(rawLabel);
    const f = norm(field);
    return f !== "" && (f.includes(target) || target.includes(f));
  });
}

/** Finds observed actions matching a structured step's action kind, target label, optional role/within, and select value. */
export function findStepTargets(actions: Action[], step: PlanStep): Action[] {
  if (
    !step.action ||
    step.action === "goto" ||
    step.action === "checkpoint" ||
    step.action === "stop" ||
    step.action === "branch" ||
    !step.target
  ) {
    return [];
  }
  if (step.action === "select") {
    const fieldMatches = selectActionsForTarget(actions, step);
    if (step.value === undefined) return fieldMatches;
    const wanted = norm(step.value);
    return fieldMatches.filter((a) => {
      const { option } = splitSelectLabel(String(a.label ?? ""));
      return (option && norm(option) === wanted) || norm(a.value) === wanted;
    });
  }
  const target = norm(step.target);
  const byKind = actions.filter(
    (a) => a.kind === step.action && matchesRole(a, step.role) && matchesWithin(a, step.within),
  );
  const exact = byKind.filter((a) => norm(a.label) === target);
  if (exact.length) return exact;
  return byKind.filter((a) => {
    const label = norm(a.label);
    return label !== "" && (label.includes(target) || target.includes(label));
  });
}

/** True when a `<select>` matching `step.target` already has `step.value` selected (so snapshot omitted that option). */
function isSelectAlreadyAtValue(actions: Action[], step: PlanStep): boolean {
  if (step.action !== "select" || !step.target || step.value === undefined) return false;
  const wanted = norm(step.value);
  return selectActionsForTarget(actions, step).some((a) => norm(a.current_value) === wanted);
}

/** Resolves a `goto` playbook step URL (relative paths via `resolvePlaybookUrl`) and enforces http/https/file scheme. */
export function resolveGotoUrl(rawUrl: string, baseDir = process.cwd()): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new CliExit("Playbook goto URL must be a non-empty URL.");
  const resolved = resolvePlaybookUrl(trimmed, baseDir, { mustExist: true });
  let parsed: URL;
  try {
    parsed = new URL(resolved);
  } catch {
    throw new CliExit(`Invalid playbook goto URL: ${rawUrl}`);
  }
  if (!ALLOWED_GOTO_SCHEMES.has(parsed.protocol)) {
    throw new CliExit(`Unsupported playbook goto URL scheme "${parsed.protocol}" (expected http:, https:, or file:)`);
  }
  return resolved;
}

/** Resolves a forward jump target (`step.id`, `"$done"`, or `"$stop"`) to a cursor index or terminal sentinel. */
export function resolveStepJump(
  steps: PlanStep[],
  target: string | undefined,
  fromIndex: number,
): number | "$done" | "$stop" {
  if (!target) return fromIndex + 1;
  if (target === "$done") return "$done";
  if (target === "$stop") return "$stop";
  const idx = steps.findIndex((s) => s.id === target);
  if (idx <= fromIndex) {
    throw new CliExit(`Invalid forward jump target "${target}" from step #${fromIndex + 1}`);
  }
  return idx;
}

/** Evaluates step predicates through the unified evaluator (including `visual:`, `aux:`, telemetry, `wait_ms`). */
export async function evaluateStepPredicates(params: {
  page: Page;
  checks: string[];
  options: AgentOptions;
  step?: PlanStep;
  stepIndex: number;
  sinceTs?: number;
  shortCircuitOnFail?: boolean;
  waitMs?: number;
}): Promise<{ verdict: CheckVerdict; items: CheckItemRecord[]; failed: string[]; page: Page }> {
  const { page, checks, options, step, stepIndex, sinceTs, shortCircuitOnFail, waitMs } = params;
  if (options.evalChecks) {
    return await options.evalChecks(page, checks, {
      sinceTs,
      stepId: step?.id,
      stepIndex,
      phaseIndex: step?.phase_index,
      shortCircuitOnFail,
      waitMs,
    });
  }
  const items: CheckItemRecord[] = checks.map((raw) => {
    try {
      const parsed = check.parseExpectation(raw);
      const outcome = check.evaluate(page, parsed, {
        downloads: options.downloads,
        allowedDomains: options.allowedDomains ?? null,
        sinceTs,
      });
      return {
        check: raw,
        verdict: outcome.verdict,
        evidence: outcome.evidence || outcome.reason || "",
        ...(outcome.reason ? { reason: outcome.reason } : {}),
        ...(step?.id ? { step_id: step.id } : {}),
        step_index: stepIndex,
        ...(step?.phase_index !== undefined ? { phase_index: step.phase_index } : {}),
        deterministic: !check.isNonDeterministicKind(parsed.kind),
      };
    } catch (error) {
      return {
        check: raw,
        verdict: "FAIL" as const,
        evidence: error instanceof Error ? error.message : String(error),
        ...(step?.id ? { step_id: step.id } : {}),
        step_index: stepIndex,
        ...(step?.phase_index !== undefined ? { phase_index: step.phase_index } : {}),
        deterministic: true,
      };
    }
  });
  const verdict: CheckVerdict = items.some((i) => i.verdict === "FAIL")
    ? "FAIL"
    : items.some((i) => i.verdict === "INCONCLUSIVE")
      ? "INCONCLUSIVE"
      : "PASS";
  const failed = items.filter((i) => i.verdict !== "PASS").map((i) => `${i.check} (${i.verdict})`);
  return { verdict, items, failed, page };
}

/** True when a Playbook's `fallback` policy disallows Jev fallback for structured target misses. */
export function effectiveFallback(plan: Plan): "jev" | "none" {
  if (plan.fallback) return plan.fallback;
  return plan.playbook_kind === "e2e" ? "none" : "jev";
}

export interface AdvanceStepsResult {
  cursor: number;
  stoppedStep?: { index: number; step: PlanStep };
  explicitDone?: boolean;
}

/** Advances `plan.step_cursor` past a just-finished human step or already-satisfied select/reverted-fill steps. */
export function advanceCompletedSteps(
  plan: Plan,
  page: Page,
  traces: PlaybookStepTrace[],
  revertedFillLabels?: ReadonlySet<string>,
): AdvanceStepsResult {
  const steps = plan.steps ?? [];
  let cursor = plan.step_cursor ?? 0;

  if (
    plan.human_step_done_cursor !== undefined &&
    plan.human_step_done_cursor >= cursor &&
    plan.human_step_done_cursor < steps.length &&
    steps[plan.human_step_done_cursor].actor === "human"
  ) {
    const doneIdx = plan.human_step_done_cursor;
    const doneStep = steps[doneIdx];
    {
      traces.push({ index: doneIdx, ...(doneStep.id ? { id: doneStep.id } : {}), what: doneStep.what, mode: "human" });
      plan.human_step_done_cursor = undefined;
      const dest = resolveStepJump(steps, doneStep.next, doneIdx);
      if (dest === "$stop") {
        return { cursor: doneIdx, stoppedStep: { index: doneIdx, step: doneStep } };
      }
      if (dest === "$done") {
        cursor = steps.length;
        plan.step_cursor = cursor;
        return { cursor, explicitDone: true };
      }
      cursor = dest;
      plan.step_cursor = cursor;
    }
  }

  const actions = (page.actions ?? []) as Action[];
  let ended: AdvanceStepsResult | null = null;
  /** Leaves a step that is already satisfied, by its `next` as if it had run. False when that ends the playbook. */
  const leave = (step: PlanStep): boolean => {
    const dest = resolveStepJump(steps, step.next, cursor);
    if (dest === "$stop") ended = { cursor, stoppedStep: { index: cursor, step } };
    else if (dest === "$done") ended = { cursor: steps.length, explicitDone: true };
    cursor = typeof dest === "number" ? dest : (ended?.cursor ?? cursor);
    plan.step_cursor = cursor;
    return !ended;
  };
  while (cursor < steps.length) {
    const candidate = steps[cursor];
    // Never auto-skip a step with explicit `when` or control actions.
    if (
      candidate.when?.length ||
      candidate.action === "checkpoint" ||
      candidate.action === "stop" ||
      candidate.action === "branch"
    ) {
      break;
    }
    if (
      candidate.action === "select" &&
      candidate.target &&
      candidate.value !== undefined &&
      findStepTargets(actions, candidate).length === 0 &&
      isSelectAlreadyAtValue(actions, candidate)
    ) {
      traces.push({
        index: cursor,
        ...(candidate.id ? { id: candidate.id } : {}),
        what: candidate.what,
        mode: "fast_path",
      });
      if (leave(candidate)) continue;
      break;
    }
    if (candidate.action !== "fill" || !candidate.target || candidate.value === undefined) break;
    const matches = findStepTargets(actions, candidate);
    if (matches.length !== 1) break;
    if (!revertedFillLabels?.has(String(matches[0].label ?? "").trim())) break;
    if (String(matches[0].value ?? "").trim() === candidate.value.trim() && leave(candidate)) continue;
    break;
  }
  return ended ?? { cursor };
}
