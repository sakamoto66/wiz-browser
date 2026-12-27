/** Attempt state, abort checks, Layer 4 helper orchestration, zone routing, and finalization. */

import type { Recorder } from "../core/metrics.ts";
import {
  type Action,
  type ActionCandidate,
  type HelperPolicy,
  type HistoryEntry,
  MutationUncertain,
  type Page,
  type Plan,
  type Policy,
  PolicyError,
  type StepFacts,
  type Value,
  type ZoneKind,
} from "../core/types.ts";
import { shownHistory } from "../policies/base.ts";
import { selectBalancedCandidates, summarizeZones } from "./facts/candidates.ts";
import { asksForAnswerOnly, withSkipped } from "./goal-intent.ts";
import { actionsIn } from "./guards.ts";
import {
  type Actor,
  type AgentResult,
  GOAL_REPORTED,
  JEV_FAILED,
  NEEDS_VALUE,
  READ_ONLY,
  UNCERTAIN,
} from "./outcomes.ts";
import type { AgentState } from "./state.ts";

const PASSWORD_RE = /password|passwd|パスワード/i;
export const OBJECT_KEYS_RE = /\bwith keys\b|\bobject with\b/i;
const RETRIEVE_RE =
  /\b(what|which|who|when|where|how many|how much|find|get|list|tell me|extract|retrieve|check|show)\b|\?/i;
export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new Error("Session aborted by shutdown");
}

const isPwd = (a: Action) => PASSWORD_RE.test([a.role, a.type, a.label, a.placeholder].filter(Boolean).join(" "));
const controls = (actions: Action[]) =>
  actions
    .filter((a) => a.kind !== "wait" && !/^skip to\b/i.test(String(a.label ?? "").trim()))
    .slice(0, 45)
    .map(
      (a) =>
        `${String(a.kind ?? "")}:${String(a.label ?? a.id ?? "")
          .replace(/\s+/g, " ")
          .slice(0, 42)}`,
    );

function missingFields(allActions: Action[], target: Action, values: Value[]): Record<string, unknown>[] {
  const provided = new Set(values.map((v) => v.label.trim().toLocaleLowerCase()));
  const fields = new Map<string, Record<string, unknown>>();
  for (const cand of [...allActions.filter((a) => a.kind === "fill" || a.kind === "upload"), target]) {
    if (isPwd(cand)) continue;
    const label = String(cand.label ?? "").trim();
    const key = `${String(cand.kind ?? "")}:${label.toLocaleLowerCase()}`;
    if (provided.has(label.toLocaleLowerCase()) && cand !== target) continue;
    const f: Record<string, unknown> = { label: label || null, role: cand.role ?? null, kind: cand.kind };
    if (cand.placeholder) f.placeholder = cand.placeholder;
    if (cand.pattern) f.pattern = cand.pattern;
    if (cand === target && "value" in cand) f.value = cand.value ?? null;
    fields.set(key, f);
  }
  return [...fields.values()];
}
export class Attempt {
  readonly browser: Actor;
  readonly policy: Policy;
  readonly plan: Plan;
  readonly recorder: Recorder;
  readonly number: number;
  readonly history: HistoryEntry[];
  readonly onChange: (page: Page) => void;
  readonly onDecision?: (decisions: number) => void;
  readonly signal?: AbortSignal;
  page: Page;
  decisions: number;
  readonly tacticalHints: string[] = [];
  private readonly started: number;

  constructor(init: {
    browser: Actor;
    policy: Policy;
    plan: Plan;
    recorder: Recorder;
    history: HistoryEntry[];
    onChange: (page: Page) => void;
    onDecision?: (decisions: number) => void;
    page: Page;
    decisions: number;
    started: number;
    signal?: AbortSignal;
  }) {
    this.browser = init.browser;
    this.policy = init.policy;
    this.plan = init.plan;
    this.recorder = init.recorder;
    this.number = init.plan.attempt ?? 1;
    this.history = init.history;
    this.onChange = init.onChange;
    this.onDecision = init.onDecision;
    this.page = init.page;
    this.decisions = init.decisions;
    this.started = init.started;
    this.signal = init.signal;
  }

  throwIfAborted(): void {
    throwIfAborted(this.signal);
  }
  bumpDecisions(): void {
    this.decisions += 1;
    this.onDecision?.(this.decisions);
  }
  pushNote(kind: string, operation: string, action: string, pageChanged = true): void {
    const base = { step: this.history.length + 1, attempt: this.number, kind, operation, action };
    this.history.push({ ...base, text: null, url: this.page.url, page_changed: pageChanged });
  }
  refuseReadOnly(kind: unknown, target: unknown, detail: string): AgentResult {
    this.recorder.event("read_only_refused", { attempt: this.number, kind, target });
    return this.finish(READ_ONLY, detail);
  }
  activePlan(): Plan {
    return this.tacticalHints.length
      ? { ...this.plan, instructions: [...(this.plan.instructions ?? []), ...this.tacticalHints] }
      : this.plan;
  }
  flushCalls(): void {
    if (this.signal?.aborted) return;
    this.recorder.flushCalls(this.policy);
    if (this.policy.events?.length) {
      for (const ev of this.policy.events) this.recorder.event(ev.type, { attempt: this.number, ...ev.fields });
      this.policy.events.length = 0;
    }
  }
  finish(outcome: string, detail: string | null = null, extra: Partial<AgentResult> = {}): AgentResult {
    const base = { outcome, detail, page: this.page, actions: actionsIn(this.history, this.number).length };
    return { ...base, decisions: this.decisions, elapsed_ms: Math.round(performance.now() - this.started), ...extra };
  }
  failure(error: unknown): AgentResult | null {
    if (error instanceof PolicyError)
      return this.finish(JEV_FAILED, error.message, error.diagnostic ? { jev: error.diagnostic } : {});
    if (error instanceof MutationUncertain) return this.finish(UNCERTAIN, `mutation uncertain: ${error.message}`);
    return null;
  }
}

async function runHelperOp<T>(
  run: Attempt,
  helper: HelperPolicy,
  step: number,
  op: "synthesize_values" | "diagnose_stall" | "replan_mid_run" | "extract_structured",
  fn: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false }> {
  const [t0, model] = [performance.now(), String(helper.config().model ?? helper.name)];
  let ok = false;
  try {
    const value = await fn();
    run.throwIfAborted();
    ok = true;
    return { ok: true, value };
  } catch (error) {
    run.throwIfAborted();
    if (error instanceof Error && error.name === "AbortError") throw error;
    return { ok: false };
  } finally {
    if (!run.signal?.aborted) {
      run.recorder.flushCalls(helper);
      const latency_ms = Math.round(performance.now() - t0);
      run.recorder.metric({ type: "helper", attempt: run.number, step, op, model, latency_ms, ok });
    }
  }
}

export async function finalizeDone(
  run: Attempt,
  state: AgentState,
  helper: HelperPolicy | null,
  step: number,
  detail: string | null,
  forceExtract = false,
): Promise<AgentResult> {
  const [goal, said] = [run.plan.goal, withSkipped(detail, state.signInBlockedUrls)];
  const want =
    forceExtract || state.reviewsScanned || state.ordersScanned || RETRIEVE_RE.test(goal) || OBJECT_KEYS_RE.test(goal);
  if (helper && helper.jobs?.answer !== "host" && want && state.collectedEvidence.length > 0) {
    const collectedEvidence = state.collectedEvidence.map((e) => ({ url: e.url, title: e.title, text: e.text }));
    const res = await runHelperOp(run, helper, step, "extract_structured", () =>
      helper.extractStructured({ goal, asksForObjectKeys: OBJECT_KEYS_RE.test(goal), collectedEvidence }),
    );
    if (res.ok) return run.finish(GOAL_REPORTED, said, { extracted: res.value.retrieved_data });
  }
  return run.finish(GOAL_REPORTED, said);
}

export async function maybeStallAndReplan(
  run: Attempt,
  state: AgentState,
  helper: HelperPolicy,
  step: number,
  allActions: Action[],
  facts: StepFacts | undefined,
  urlVisits: number,
  diagnosed: boolean,
  forceOnStuck = false,
): Promise<{ diagnosed: boolean; recovered: boolean; done?: AgentResult }> {
  let [nextDiag, past] = [diagnosed, shownHistory(run.history, run.plan.files, run.page.url)];
  const [url, title, snippet, ctrls] = [
    String(run.page.url ?? ""),
    String(run.page.title ?? ""),
    String(run.page.text ?? ""),
    controls(allActions),
  ];
  if ((forceOnStuck || state.consecutiveNoChange === 2) && !state.stuckHint && !nextDiag) {
    nextDiag = true;
    const base = { goal: run.plan.goal, url, title, pageSnippet: snippet.slice(0, 1200) };
    const res = await runHelperOp(run, helper, step, "diagnose_stall", () =>
      helper.diagnoseStall({
        ...base,
        recentHistory: past.slice(-8),
        availableControls: ctrls,
        ...(facts ? { facts } : {}),
      }),
    );
    const hint = res.ok && res.value ? res.value : null;
    if (hint) {
      state.stuckHint = hint;
      if (facts) facts.recoveryHint = hint;
      if (forceOnStuck) {
        run.pushNote("recovery", "STALL_DIAGNOSIS", hint);
        return { diagnosed: nextDiag, recovered: true };
      }
    }
  }
  if (
    state.replansUsed < 2 &&
    (forceOnStuck || step === 5 || step === 10 || state.consecutiveNoChange >= 2 || (urlVisits >= 3 && step >= 4))
  ) {
    state.replansUsed += 1;
    const base = {
      goal: run.plan.goal,
      url,
      title,
      history: past.slice(-10),
      pageSnippet: snippet.slice(0, 1400),
    };
    const evidenceUrls = state.collectedEvidence.map((e) => e.url);
    const res = await runHelperOp(run, helper, step, "replan_mid_run", () =>
      helper.replanMidRun({ ...base, availableControls: ctrls, evidenceUrls, ...(facts ? { facts } : {}) }),
    );
    if (res.ok) {
      state.strategicReplan = res.value;
      if (facts) facts.strategicReplan = res.value;
      if (res.value.already_has_answer && asksForAnswerOnly(run.plan.goal)) {
        const done = await finalizeDone(
          run,
          state,
          helper,
          step,
          res.value.diagnosis || "replan confirmed answer available",
          true,
        );
        return { diagnosed: nextDiag, recovered: false, done };
      }
      if (forceOnStuck && res.value.next_strategy) {
        run.pushNote("recovery", "STALL_DIAGNOSIS", res.value.next_strategy);
        return { diagnosed: nextDiag, recovered: true };
      }
    }
  }
  return { diagnosed: nextDiag, recovered: false };
}

export async function routeZonesIfLarge(
  run: Attempt,
  usable: ActionCandidate[],
  state: AgentState,
  step: number,
): Promise<ActionCandidate[]> {
  if (usable.length <= 34 || !run.policy.scoreZones) return selectBalancedCandidates(usable, run.plan.goal, 34);
  const pageInfo = { url: String(run.page.url ?? ""), title: String(run.page.title ?? "") };
  const zoneScores = await run.policy.scoreZones(
    run.plan.goal,
    pageInfo,
    summarizeZones(usable),
    state.strategicReplan,
  );
  run.throwIfAborted();
  run.flushCalls();
  const weights: Partial<Record<ZoneKind, number>> = { ...zoneScores };
  const rz = state.strategicReplan?.recommended_zone;
  if (rz) weights[rz] = (weights[rz] ?? 0) + 1.5;
  const selected = selectBalancedCandidates(usable, run.plan.goal, 34, weights);
  const top_zones = (Object.entries(weights) as [ZoneKind, number][])
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([z]) => z);
  const m = { type: "zone_route" as const, attempt: run.number, step, total_usable: usable.length };
  run.recorder.metric({ ...m, selected: selected.length, routed: true, top_zones });
  return selected;
}

export async function resolveOrMissingValue(
  run: Attempt,
  state: AgentState,
  helper: HelperPolicy | null,
  step: number,
  target: Action,
  allActions: Action[],
  pageText: string,
  facts: StepFacts,
): Promise<{ text: string } | { result: AgentResult }> {
  const pageUrl = String(run.page.url ?? "");
  if (helper && helper.jobs?.values !== "host" && target.kind === "fill" && !isPwd(target)) {
    const fields = allActions
      .filter((a) => a.kind === "fill" && !isPwd(a))
      .map((a) => ({
        label: String(a.label ?? ""),
        ...(a.role ? { role: String(a.role) } : {}),
        ...(a.placeholder ? { placeholder: String(a.placeholder) } : {}),
        ...(a.pattern ? { pattern: String(a.pattern) } : {}),
        ...(a.value !== undefined ? { currentValue: String(a.value) } : {}),
        ...(a.context ? { context: String(a.context) } : {}),
      }));
    const req = {
      goal: run.plan.goal,
      fields,
      pageSnippet: pageText.slice(0, 1200),
      existingValues: run.plan.values ?? [],
      facts,
    };
    const synth = await runHelperOp(run, helper, step, "synthesize_values", () => helper.synthesizeValues(req));
    if (synth.ok) {
      for (const [lbl, val] of Object.entries(synth.value)) state.setCachedValue(lbl, undefined, val, pageUrl);
      const val =
        synth.value[String(target.label ?? "")] ?? state.getCachedValue(target.label, target.placeholder, pageUrl);
      if (val !== undefined) return { text: val };
    }
  }
  const missing = missingFields(allActions, target, run.plan.values ?? []);
  run.recorder.event("needs_value", { attempt: run.number, fields: missing.length });
  const what = target.kind === "upload" ? "file" : "value";
  const detail = `no ${what} from the plan fits this field; provide values for all current-page fields without a matching value`;
  return { result: run.finish(NEEDS_VALUE, detail, { ...(missing[0] ? { field: missing[0] } : {}), fields: missing }) };
}
