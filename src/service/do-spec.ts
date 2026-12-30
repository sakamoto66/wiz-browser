/** Session spec compilation (Playbooks, `phases`, checkpoints, `stop_if`, `wait_ms`) for `executeDo`. */

import type { AuxSelection } from "../agent/aux-config.ts";
import type { Driver } from "../browser/driver.ts";
import { CliExit } from "../commands/context.ts";
import type { Recorder } from "../core/metrics.ts";
import type { Page, PlanStep, Policy, Value } from "../core/types.ts";
import { splitFinalCheckpoints } from "../storage/playbook/steps.ts";
import {
  fillParams,
  type Playbook,
  parseStopIf,
  parseWaitMs,
  resolvePlaybookUrl,
  type StopRule,
} from "../storage/playbook.ts";
import type * as session from "../storage/session.ts";
import { expandPlaybookSteps, validateCheckpoints, validateChecks } from "./do-receipt.ts";
import { evaluateUnifiedChecks, type UnifiedEvalOptions } from "./eval-checks.ts";
import type { DoInput, DoPhaseInput, SessionMode } from "./types.ts";

export const valuesFromRecord = (record?: Record<string, string>): Value[] =>
  record ? Object.entries(record).map(([label, value]) => ({ label, value: String(value) })) : [];

export const mergeValues = (existing: Value[], incoming: Value[]): Value[] => [
  ...new Map([...existing, ...incoming].map((v) => [v.label, v])).values(),
];

export function compilePhases(phases: DoPhaseInput[]): { steps: PlanStep[]; stopIf: StopRule[] } {
  const steps: PlanStep[] = [];
  const stopIf: StopRule[] = [];
  for (let i = 0; i < phases.length; i += 1) {
    const phase = phases[i];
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
  let mode: SessionMode = input.mode ?? "normal";

  if (matchedPb) {
    const params = input.params ?? {};
    if (!startUrl && matchedPb.start_url) {
      startUrl = resolvePlaybookUrl(fillParams(matchedPb.start_url, params), matchedPb.baseDir, { mustExist: true });
    }
    if (!goal) goal = fillParams(matchedPb.title, params);
    const paramValues: Value[] = Object.entries(params).map(([k, v]) => ({ label: k, value: v }));
    values = mergeValues(paramValues, values);
    for (const f of matchedPb.facts) {
      if (!facts.includes(f)) facts.push(f);
    }
    // Final checkpoints are judged by code, not steps for Jev to follow.
    for (const s of matchedPb.steps.slice(0, splitFinalCheckpoints(matchedPb.step_specs).steps.length || undefined)) {
      const step = fillParams(s, params).trim();
      if (step && !notes.includes(step)) notes.push(step);
    }
    steps = expandPlaybookSteps(matchedPb, params);
    for (const r of matchedPb.stop_if) {
      rawStopIf.push({
        ...r,
        when: r.when.map((w) => fillParams(w, params)),
        ...(r.reason ? { reason: fillParams(r.reason, params) } : {}),
      });
    }
    playbookKind = matchedPb.kind;
    fallback = matchedPb.fallback;
    waitMs = matchedPb.wait_ms;
    if (matchedPb.mode === "read_only" && !input.mode) mode = "read_only";
  }
  if (input.phases?.length) {
    const compiled = compilePhases(input.phases);
    steps = compiled.steps;
    rawStopIf.push(...compiled.stopIf);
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
  // A playbook's own conditions are strict once its steps run by themselves; prose steps leave Jev to get there.
  // The checkpoints after a playbook's last action are its final conditions.
  const split = matchedPb && steps ? splitFinalCheckpoints(steps) : null;
  if (split?.finals.length) steps = split.steps.length ? split.steps : undefined;
  const structured = Boolean(steps?.length && steps.every((s) => s.action || s.actor === "human"));
  const fallbackOnFail = structured || playbookKind === "e2e" ? "stop" : "continue_work";
  const finals = (split?.finals ?? []).map((s) => ({ expect: s.expect ?? [], on_fail: s.on_fail, reason: s.reason }));
  const points = [...validateCheckpoints(finals, fallbackOnFail), ...validateCheckpoints(input.checkpoints ?? [])];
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
  };
}

/** Replaces the completion conditions a later call gives anew. */
export function applyConditionUpdates(state: session.State, input: DoInput): void {
  const { plan } = state;
  if (input.checkpoints !== undefined) {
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
