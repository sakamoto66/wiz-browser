/** Session spec compilation (Playbooks, `phases`, checkpoints, `stop_if`, `wait_ms`) for `executeDo`. */

import type { AuxSelection } from "../agent/aux-config.ts";
import type { Driver } from "../browser/driver.ts";
import { CliExit } from "../commands/context.ts";
import type { Recorder } from "../core/metrics.ts";
import type { Page, Plan, PlanStep, Policy, Value } from "../core/types.ts";
import { splitFinalCheckpoints } from "../storage/playbook/steps.ts";
import {
  fillParams,
  type Playbook,
  parseMode,
  parseStopIf,
  parseWaitMs,
  resolvePlaybookUrl,
  type StopRule,
} from "../storage/playbook.ts";
import type * as session from "../storage/session.ts";
import { expandPlaybookSteps, validateCheckpoints, validateChecks } from "./do-receipt.ts";
import { evaluateUnifiedChecks, type UnifiedEvalOptions } from "./eval-checks.ts";
import type { CheckItemResult, DoInput, DoPhaseInput, SessionMode } from "./types.ts";

export const valuesFromRecord = (record?: Record<string, string>): Value[] =>
  record ? Object.entries(record).map(([label, value]) => ({ label, value: String(value) })) : [];

export const mergeValues = (existing: Value[], incoming: Value[]): Value[] => [
  ...new Map([...existing, ...incoming].map((v) => [v.label, v])).values(),
];

function isPlainFinalCheckpoint(step: PlanStep): boolean {
  return (
    step.action === "checkpoint" &&
    step.actor !== "human" &&
    !step.id &&
    !step.when?.length &&
    !step.on_inconclusive &&
    step.wait_ms === undefined &&
    !step.next
  );
}

/** Lifts only plain trailing checkpoints into `plan.checkpoints`; steps with control fields stay in `steps`. */
function splitPlainFinalCheckpoints(all: PlanStep[]): { steps: PlanStep[]; finals: PlanStep[] } {
  let end = all.length;
  while (end > 0 && isPlainFinalCheckpoint(all[end - 1])) end -= 1;
  return { steps: all.slice(0, end), finals: all.slice(end) };
}

export function compilePhases(phases: DoPhaseInput[]): { steps: PlanStep[]; stopIf: StopRule[] } {
  const steps: PlanStep[] = [];
  const stopIf: StopRule[] = [];
  for (let i = 0; i < phases.length; i += 1) {
    const phase = phases[i];
    const raw = phase as unknown as Record<string, unknown>;
    const deprecated = (["checks", "assert"] as const).filter((key) => key in raw);
    if (deprecated.length) {
      throw new CliExit(
        `Phase #${i + 1}: \`${deprecated.join("`, `")}\` ${deprecated.length > 1 ? "were" : "was"} removed: pass \`checkpoints\` instead.`,
      );
    }
    const goal = phase.goal?.trim();
    if (!goal) throw new CliExit(`Phase #${i + 1} requires a non-empty \`goal\`.`);
    const waitMs = phase.wait_ms !== undefined ? parseWaitMs(phase.wait_ms) : undefined;
    const points = phase.checkpoints?.length ? validateCheckpoints(phase.checkpoints, "stop") : [];
    if (phase.stop_if?.length) {
      const rules = parseStopIf(phase.stop_if);
      for (const r of rules) validateChecks(r.when, { forbidModel: true });
      stopIf.push(...rules);
    }
    const wait = waitMs !== undefined ? { wait_ms: waitMs } : {};
    steps.push({ ...(phase.id ? { id: phase.id } : {}), what: goal, actor: "agent", ...wait, phase_index: i });
    for (const [n, point] of points.entries()) {
      steps.push({
        ...(phase.id ? { id: `${phase.id}_checkpoint${n ? n + 1 : ""}` } : {}),
        what: `Phase ${i + 1} checkpoint`,
        actor: "agent",
        action: "checkpoint",
        expect: point.expect,
        on_fail: point.on_fail,
        ...(point.reason ? { reason: point.reason } : {}),
        ...wait,
        phase_index: i,
      });
    }
  }
  return { steps, stopIf };
}

/**
 * Expands one Playbook with `params`: structured steps (plain trailing checkpoints split out as final
 * conditions), the playbook's stop rules, and its prose step notes — everything built from params.
 */
export function expandPlaybookSpec(matchedPb: Playbook, params: Record<string, string>) {
  // Final checkpoints are judged by code, not steps for Jev to follow.
  const actionCount = matchedPb.step_specs.length
    ? splitFinalCheckpoints(matchedPb.step_specs).steps.length
    : matchedPb.steps.length;
  const notes: string[] = [];
  for (const s of matchedPb.steps.slice(0, actionCount)) {
    const step = fillParams(s, params).trim();
    if (step && !notes.includes(step)) notes.push(step);
  }
  const expanded = expandPlaybookSteps(matchedPb, params);
  const stopIf: StopRule[] = matchedPb.stop_if.map((r) => ({
    ...r,
    when: r.when.map((w) => fillParams(w, params)),
    ...(r.reason ? { reason: fillParams(r.reason, params) } : {}),
  }));
  // A playbook's own conditions are strict once its steps run by themselves; prose steps leave Jev to get there.
  // Plain trailing checkpoints become final conditions; those with id/when/wait_ms/next stay in `steps`.
  const split = expanded ? splitPlainFinalCheckpoints(expanded) : null;
  const steps = split?.finals.length ? (split.steps.length ? split.steps : undefined) : expanded;
  const structured = Boolean(steps?.length && steps.every((s) => s.action || s.actor === "human"));
  const fallbackOnFail = structured || matchedPb.kind === "e2e" ? "stop" : "continue_work";
  const finals = (split?.finals ?? []).map((s) => ({ expect: s.expect ?? [], on_fail: s.on_fail, reason: s.reason }));
  return { steps, checkpoints: validateCheckpoints(finals, fallbackOnFail), stopIf, notes };
}

export function resolveSessionSpec(input: DoInput, matchedPb: Playbook | null, domainFacts: string[]) {
  if (input.phases?.length && matchedPb) {
    throw new CliExit("Cannot combine `phases` with `playbook` on the same session.");
  }
  let startUrl = input.url?.trim() || "";
  let goal = input.goal?.trim() || "";
  let values = valuesFromRecord(input.values);
  const facts = [...domainFacts];
  const notes: string[] = [];
  let steps: PlanStep[] | undefined;
  let playbookKind: "workflow" | "e2e" | undefined;
  let fallback: "jev" | "none" | undefined;
  let waitMs: number | undefined;
  const rawStopIf: StopRule[] = [];
  let playbookFinals: ReturnType<typeof expandPlaybookSpec>["checkpoints"] = [];
  let phaseStopIf: StopRule[] = [];
  let mode: SessionMode = parseMode(input.mode);

  if (matchedPb) {
    const params = input.params ?? {};
    if (!startUrl && matchedPb.start_url) {
      startUrl = resolvePlaybookUrl(fillParams(matchedPb.start_url, params), matchedPb.baseDir, { mustExist: true });
    }
    if (!goal) goal = fillParams(matchedPb.title, params);
    values = mergeValues(valuesFromRecord(params), values);
    for (const f of matchedPb.facts) {
      if (!facts.includes(f)) facts.push(f);
    }
    const expanded = expandPlaybookSpec(matchedPb, params);
    notes.push(...expanded.notes);
    steps = expanded.steps;
    playbookFinals = expanded.checkpoints;
    rawStopIf.push(...expanded.stopIf);
    playbookKind = matchedPb.kind;
    fallback = matchedPb.fallback;
    waitMs = matchedPb.wait_ms;
    if (matchedPb.mode === "read_only" && !input.mode) mode = "read_only";
  }
  if (input.phases?.length) {
    const compiled = compilePhases(input.phases);
    steps = compiled.steps;
    phaseStopIf = compiled.stopIf;
    rawStopIf.push(...phaseStopIf);
    if (!goal) goal = input.phases.map((p) => p.goal.trim()).join(" -> ");
  }
  if (input.stop_if?.length) {
    const rules = parseStopIf(input.stop_if);
    for (const r of rules) validateChecks(r.when, { forbidModel: true });
    rawStopIf.push(...rules);
  }
  if (input.wait_ms !== undefined) waitMs = parseWaitMs(input.wait_ms);

  if (startUrl && !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(startUrl)) {
    startUrl = resolvePlaybookUrl(startUrl, process.cwd(), { mustExist: true });
  }
  if (!startUrl) {
    throw new CliExit("`url` is required when starting a new session (or specify a playbook with `start_url`).");
  }
  if (!goal) throw new CliExit("`goal` is required (or specify a playbook or `phases`).");
  for (const r of rawStopIf) validateChecks(r.when, { forbidModel: true });
  const points = [...playbookFinals, ...validateCheckpoints(input.checkpoints ?? [])];
  const checkpoints = points.length ? points : undefined;
  return {
    checkpoints,
    startUrl,
    goal,
    values,
    facts,
    notes,
    steps,
    playbookKind,
    fallback,
    waitMs,
    mode,
    stopIf: rawStopIf,
    phaseStopIf,
  };
}

/** Drops the verdicts of conditions that are no longer asked, or not judged since: they would decide this call's result. */
export function dropVerdicts(state: session.State, isStale: (item: CheckItemResult) => boolean): void {
  if (Array.isArray(state.check_items)) {
    state.check_items = state.check_items.filter((item: CheckItemResult) => !isStale(item));
  }
}

/** The verdicts of conditions that belong to no step: final checkpoints and `stop_if`. */
export function dropVerdictsOf(state: session.State, checks: string[]): void {
  dropVerdicts(state, (item) => item.step_index === undefined && checks.includes(item.check));
}

/** Replaces the completion conditions a later call gives anew. */
export function applyConditionUpdates(state: session.State, input: DoInput): void {
  const plan: Plan = state.plan;
  if (input.checkpoints !== undefined) {
    dropVerdictsOf(
      state,
      (plan.checkpoints ?? []).flatMap((c) => c.expect),
    );
    plan.checkpoints = input.checkpoints.length ? validateCheckpoints(input.checkpoints) : undefined;
    delete plan.checkpoint_warnings;
    state.checks_passed = false;
  }
}

/** Creates the loop's `evalChecks` callback, bound to session state and driver. */
export function buildLoopEvalCallbacks(params: {
  state: session.State;
  driver: Driver;
  policy: Policy;
  recorder: Recorder;
  aux?: AuxSelection;
  signal: AbortSignal;
}) {
  const { state, driver, policy, recorder, aux, signal } = params;
  const baseEval = {
    allowedDomains: state.allowed_domains ?? null,
    downloads: state.downloads ?? [],
    downloadDirSet: Boolean(state.download_dir),
    aux,
    signal,
    autoReadMarkers: new Set<string>(),
  };
  const evalChecks = (page: Page, rawChecks: string[], evalOpts: UnifiedEvalOptions = {}) =>
    evaluateUnifiedChecks(page, rawChecks, driver, policy, recorder, { ...evalOpts, ...baseEval });
  return { evalChecks };
}
