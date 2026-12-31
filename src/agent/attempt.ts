/** Attempt state, abort checks, zone routing, and finalization. */

import type { Recorder } from "../core/metrics.ts";
import {
  type Action,
  type ActionCandidate,
  type CheckItemRecord,
  type Downloaded,
  type HistoryEntry,
  MutationUncertain,
  type Page,
  type Plan,
  type PlaybookStepTrace,
  type Policy,
  PolicyError,
  type StoppedByInfo,
  type Value,
  type ZoneKind,
} from "../core/types.ts";
import type { AuxSelection } from "./aux-config.ts";
import { warnedEnd } from "./checkpoint-warnings.ts";
import { selectBalancedCandidates, summarizeZones } from "./facts/candidates.ts";
import { withSkipped } from "./goal-intent.ts";
import { actionsIn } from "./guards.ts";
import { type PendingHumanGate, pendingHumanStep } from "./human-gate.ts";
import {
  type Actor,
  type AgentResult,
  GOAL_REPORTED,
  JEV_FAILED,
  NEEDS_HUMAN,
  NEEDS_VALUE,
  READ_ONLY,
  UNCERTAIN,
} from "./outcomes.ts";
import type { AgentState } from "./state.ts";

const PASSWORD_RE = /password|passwd|パスワード/i;
export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new Error("Session aborted by shutdown");
}

const isPwd = (a: Action) => PASSWORD_RE.test([a.role, a.type, a.label, a.placeholder].filter(Boolean).join(" "));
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
  readonly aux?: AuxSelection;
  page: Page;
  decisions: number;
  readonly tacticalHints: string[] = [];
  readonly stepTraces: PlaybookStepTrace[];
  readonly checkItems: CheckItemRecord[];
  readonly downloads: Downloaded[];
  stoppedBy?: StoppedByInfo;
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
    aux?: AuxSelection;
    stepTraces?: PlaybookStepTrace[];
    checkItems?: CheckItemRecord[];
    downloads?: Downloaded[];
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
    this.aux = init.aux;
    this.stepTraces = init.stepTraces ?? [];
    this.checkItems = init.checkItems ?? [];
    this.downloads = init.downloads ?? [];
  }

  throwIfAborted(): void {
    throwIfAborted(this.signal);
  }
  bumpDecisions(): void {
    this.decisions += 1;
    this.onDecision?.(this.decisions);
  }
  /** Takes back that a condition was inconclusive, once it is judged again and no longer stops the run. */
  settleChecks(checks: string[], stepIndex?: number): void {
    const settled = (item: CheckItemRecord) =>
      item.verdict === "INCONCLUSIVE" && item.step_index === stepIndex && checks.includes(item.check);
    // In place: the session holds the same list.
    this.checkItems.splice(0, this.checkItems.length, ...this.checkItems.filter((item) => !settled(item)));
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
    const traces = this.stepTraces.length ? { step_traces: this.stepTraces } : {};
    const checks = this.checkItems.length ? { check_items: this.checkItems } : {};
    const downloads = this.downloads.length ? { downloads: this.downloads } : {};
    const stoppedBy = this.stoppedBy ? { stopped_by: this.stoppedBy } : {};
    return {
      ...base,
      decisions: this.decisions,
      elapsed_ms: Math.round(performance.now() - this.started),
      ...traces,
      ...checks,
      ...downloads,
      ...stoppedBy,
      ...extra,
    };
  }
  failure(error: unknown): AgentResult | null {
    if (error instanceof PolicyError)
      return this.finish(JEV_FAILED, error.message, error.diagnostic ? { jev: error.diagnostic } : {});
    if (error instanceof MutationUncertain) return this.finish(UNCERTAIN, `mutation uncertain: ${error.message}`);
    return null;
  }
}

/** Pauses execution at an uncompleted `actor === "human"` (`[person]`) step and returns `NEEDS_HUMAN`. */
export function pauseForHumanGate(run: Attempt, gate: PendingHumanGate, rule: string): AgentResult {
  run.plan.awaiting_human_cursor = gate.index;
  run.recorder.event("fast_path", { attempt: run.number, rule, step: gate.index, target: gate.step.what });
  return run.finish(NEEDS_HUMAN, `Manual step required: ${gate.step.what}`);
}

export function finalizeDone(
  run: Attempt,
  state: AgentState,
  detail: string | null,
  extra: Partial<AgentResult> = {},
): AgentResult {
  const pendingHuman = pendingHumanStep(run.plan);
  if (pendingHuman) return pauseForHumanGate(run, pendingHuman, "playbook_human_done_gate");
  const warned = warnedEnd(run.plan);
  if (warned) return run.finish(warned.outcome, warned.detail);
  const mergedExtra =
    !extra.extracted && state.scannedSectionData ? { ...extra, extracted: state.scannedSectionData } : extra;
  return run.finish(GOAL_REPORTED, withSkipped(detail, state.signInBlockedUrls), mergedExtra);
}

export async function routeZonesIfLarge(
  run: Attempt,
  usable: ActionCandidate[],
  step: number,
): Promise<ActionCandidate[]> {
  if (usable.length <= 34 || !run.policy.scoreZones) return selectBalancedCandidates(usable, run.plan.goal, 34);
  const pageInfo = { url: String(run.page.url ?? ""), title: String(run.page.title ?? "") };
  const zoneScores = await run.policy.scoreZones(run.plan.goal, pageInfo, summarizeZones(usable));
  run.throwIfAborted();
  run.flushCalls();
  const weights: Partial<Record<ZoneKind, number>> = { ...zoneScores };
  const selected = selectBalancedCandidates(usable, run.plan.goal, 34, weights);
  const top_zones = (Object.entries(weights) as [ZoneKind, number][])
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([z]) => z);
  const m = { type: "zone_route" as const, attempt: run.number, step, total_usable: usable.length };
  run.recorder.metric({ ...m, selected: selected.length, routed: true, top_zones });
  return selected;
}

/** No value in the plan fits the field the loop chose: the caller has to give one. */
export function needsValue(run: Attempt, target: Action, allActions: Action[]): AgentResult {
  const missing = missingFields(allActions, target, run.plan.values ?? []);
  run.recorder.event("needs_value", { attempt: run.number, fields: missing.length });
  const what = target.kind === "upload" ? "file" : "value";
  const detail = `no ${what} from the plan fits this field; provide values for all current-page fields without a matching value`;
  return run.finish(NEEDS_VALUE, detail, { ...(missing[0] ? { field: missing[0] } : {}), fields: missing });
}
