/** Turns a `browser_do` run log into draft steps, with warnings about what the draft cannot replay. */

import type { Checkpoint, HistoryEntry, StopRule } from "../../core/types.ts";
import { type Distilled, type DistillOptions, type LogEvent, pushUnique } from "./distill-common.ts";
import { distillFromHistory, stripUrlSecrets } from "./distill-history.ts";
import type { PlaybookMode } from "./format.ts";

/** Button names compared as the read-only rule compares them. */
const controlKey = (name: unknown): string =>
  String(name ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/** The page an opened URL names, without the query that could not be kept. */
function pageOf(url: string): string {
  return stripUrlSecrets(url).cleanUrl.split(/[?#]/)[0];
}

/**
 * What an allowed button's name can match. A typed value in it was logged as `{label}`, which stands for any text, so a
 * match through one only suggests that the button is the allowed one.
 */
function controlPattern(name: unknown): RegExp {
  const parts = controlKey(name).split(/\{[^{}]+\}/);
  return new RegExp(`^${parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".+")}$`);
}

/** True when saving this URL would drop what picks the page: a query value that is not a parameter, or a hidden one. */
function losesQuery(url: string): boolean {
  const query = (value: string) => value.split("#")[0].split("?").slice(1).join("?");
  return /%3Credacted%3E|<redacted>/i.test(url) || query(url) !== query(stripUrlSecrets(url).cleanUrl);
}

/**
 * A session's history with what only its log has: the pages the host opened by URL and the step checkpoints that held,
 * each after the action it followed. `lost` names the opened pages whose query values are not known.
 */
export function withLoggedEvents(
  history: HistoryEntry[],
  events: LogEvent[],
): { history: HistoryEntry[]; lost: string[] } {
  const starts = events.filter((e) => e.type === "run_start");
  // Several runs in one file cannot be told apart.
  if (starts.length !== 1) return { history, lost: [] };
  const lastAttempt = Math.max(1, ...history.map((h) => h.attempt ?? 1));
  const after = new Map<number, HistoryEntry[]>();
  const lost: string[] = [];
  let step = 0;
  for (const ev of events) {
    if (ev.type === "step" && typeof ev.step === "number") step = ev.step;
    // An attempt without an action has no steps to save, and would hide those of the one before.
    if (Number(ev.attempt ?? 1) > lastAttempt) continue;
    let entry: HistoryEntry | null = null;
    if (ev.type === "host_input" && typeof ev.url === "string") {
      if (ev.url === starts[0].url || !losesQuery(ev.url)) entry = { attempt: ev.attempt, kind: "goto", url: ev.url };
      else pushUnique(lost, pageOf(ev.url));
    } else if (ev.type === "checkpoint" && ev.verdict === "PASS" && Array.isArray(ev.expect)) {
      entry = { attempt: ev.attempt, kind: "checkpoint", expect: ev.expect };
    }
    if (entry) after.set(step, [...(after.get(step) ?? []), entry]);
  }
  const merged = [...(after.get(0) ?? [])];
  for (const entry of history) merged.push(entry, ...(after.get(Number(entry.step)) ?? []));
  return { history: merged, lost };
}

interface Run {
  readOnly: boolean;
  startUrl: string;
  stepResults: Map<number, boolean>;
  history: HistoryEntry[];
  valueLabels: string[];
  regionsUsed: string[];
  pagesVisited: string[];
  warnings: string[];
  stopIf: StopRule[];
  /** The last call's final checkpoints that held. Their conditions are also in its `verify` event. */
  checkpoints: Checkpoint[];
  allowedControls: { name: string; pattern: RegExp }[];
  allowedPressed: string[];
  maybeAllowed: string[];
  openedQueryLost: string[];
}

/** A URL the host asked for becomes a `goto`, unless its query values are gone; allowed buttons are remembered. */
function addHostInput(run: Run, ev: LogEvent): void {
  if (typeof ev.url === "string") {
    if (ev.url === run.startUrl || !losesQuery(ev.url)) {
      run.history.push({ attempt: ev.attempt, kind: "goto", url: ev.url });
    } else {
      const page = pageOf(ev.url);
      pushUnique(run.openedQueryLost, page);
      pushUnique(
        run.warnings,
        `The run opened ${page} with query values, which are not saved: add that \`goto\` step.`,
      );
    }
  }
  if (Array.isArray(ev.allow_controls)) {
    run.allowedControls.push(...ev.allow_controls.map((n) => ({ name: controlKey(n), pattern: controlPattern(n) })));
  }
}

function addStep(run: Run, ev: LogEvent): void {
  if (run.readOnly) {
    const pressed = controlKey(ev.action);
    if (run.allowedControls.some((one) => one.name === pressed)) pushUnique(run.allowedPressed, ev.action);
    else if (run.allowedControls.some((one) => one.pattern.test(pressed))) pushUnique(run.maybeAllowed, ev.action);
  }
  pushUnique(run.regionsUsed, ev.region, (r) => r.includes("<redacted>"));
  if (typeof ev.value === "string" && ev.value.trim()) run.valueLabels.push(ev.value.trim());
  const changed = typeof ev.step === "number" ? (run.stepResults.get(ev.step) ?? null) : null;
  run.history.push({
    step: ev.step,
    attempt: ev.attempt,
    kind: ev.kind,
    operation: ev.operation,
    action: ev.action,
    url: ev.url,
    page_changed: typeof ev.page_changed === "boolean" ? ev.page_changed : changed,
    ...(Array.isArray(ev.downloads) ? { downloads: ev.downloads } : {}),
  });
}

function addStopRules(run: Run, ev: LogEvent): void {
  if (!Array.isArray(ev.stop_if)) return;
  for (const r of ev.stop_if) {
    if (r && typeof r === "object" && Array.isArray(r.when) && r.when.length) run.stopIf.push(r as StopRule);
  }
}

function addFailure(run: Run, ev: LogEvent): void {
  const msg = typeof ev.message === "string" ? ev.message : typeof ev.error === "string" ? ev.error : ev.type;
  pushUnique(run.warnings, `${ev.type}: ${msg}`);
}

function readEvent(run: Run, ev: LogEvent): void {
  if ((ev.type === "page" || ev.type === "step") && typeof ev.url === "string") {
    pushUnique(run.pagesVisited, stripUrlSecrets(ev.url).cleanUrl);
  }
  if (ev.type === "checkpoints" && Array.isArray(ev.passed)) run.checkpoints = ev.passed as Checkpoint[];
  else if (ev.type === "host_input") addHostInput(run, ev);
  else if (ev.type === "step") addStep(run, ev);
  else if (ev.type === "checkpoint" && ev.verdict === "PASS" && Array.isArray(ev.expect)) {
    run.history.push({ step: ev.step, attempt: ev.attempt, kind: "checkpoint", expect: ev.expect });
  } else if (ev.type === "run_start") addStopRules(run, ev);
  else if ((ev.type === "escalation" || ev.type === "attempt_end") && typeof ev.reason === "string") {
    pushUnique(run.warnings, `${ev.type}: ${ev.reason}`);
  } else if (ev.type === "jev_failed" || ev.type === "error") addFailure(run, ev);
}

/** Warnings about the run as a whole, after the ones its events gave. */
function addRunWarnings(run: Run, runEnd: LogEvent | undefined, status?: string, verified?: boolean | null): void {
  if (status && status !== "done") {
    run.warnings.push(`Run ended with status="${status}"${runEnd?.reason ? ` (${String(runEnd.reason)})` : ""}.`);
  }
  if (verified === false) {
    run.warnings.push("Run ended with verified=false; review carefully before saving or approving.");
  }
  if (run.allowedPressed.length) {
    run.warnings.push(
      `A read-only playbook refuses these buttons, which the run was allowed: ${run.allowedPressed.join(", ")}.`,
    );
  }
  if (run.maybeAllowed.length) {
    run.warnings.push(
      `Check the mode: a read-only playbook may refuse these buttons, which the run may have been allowed: ${run.maybeAllowed.join(", ")}.`,
    );
  }
}

/** Whether each step changed the page, which `step_result` events report after the step. */
function stepResultsOf(events: LogEvent[]): Map<number, boolean> {
  const results = new Map<number, boolean>();
  for (const ev of events) {
    if (ev.type === "step_result" && typeof ev.step === "number" && typeof ev.page_changed === "boolean") {
      results.set(ev.step, ev.page_changed);
    }
  }
  return results;
}

export function distillRunEvents(id: string, events: LogEvent[], options: DistillOptions): Distilled {
  const runStart = events.find((e) => e.type === "run_start");
  const runEnd = [...events].reverse().find((e) => e.type === "run_end");
  const firstPage = events.find((e) => e.type === "page" && typeof e.url === "string");
  const rawStartUrl = String(runStart?.url ?? firstPage?.url ?? "");

  const run: Run = {
    readOnly: runStart?.mode === "read_only",
    startUrl: rawStartUrl,
    stepResults: stepResultsOf(events),
    history: [],
    valueLabels: [],
    regionsUsed: [],
    pagesVisited: [],
    warnings: [],
    stopIf: [],
    checkpoints: [],
    allowedControls: [],
    allowedPressed: [],
    maybeAllowed: [],
    openedQueryLost: [],
  };
  for (const ev of events) readEvent(run, ev);

  const runStatus = typeof runEnd?.status === "string" ? runEnd.status : undefined;
  const verified = runEnd && "verified" in runEnd ? (runEnd.verified as boolean | null) : undefined;
  addRunWarnings(run, runEnd, runStatus, verified);

  const mode: PlaybookMode = options.mode ?? (run.readOnly ? "read_only" : "normal");
  const title = options.title?.trim() || (typeof runStart?.goal === "string" ? runStart.goal.trim() : "") || id;
  const spec = distillFromHistory({
    id,
    title,
    startUrl: rawStartUrl,
    history: run.history,
    valueLabels: run.valueLabels,
    facts: options.facts,
    checkpoints: run.checkpoints,
    stop_if: run.stopIf,
    mode,
  });

  return {
    spec,
    summary: {
      source: "run",
      events_count: events.length,
      actions_count: run.history.filter((h) => h.kind !== "goto").length,
      unsupported_count: 0,
      redacted_count: 0,
      regions_used: run.regionsUsed,
      pages_visited: run.pagesVisited,
      ...(runStatus ? { run_status: runStatus } : {}),
      ...(verified !== undefined ? { verified } : {}),
      ...(run.allowedPressed.length ? { allowed_controls_pressed: run.allowedPressed } : {}),
      ...(losesQuery(rawStartUrl) ? { start_query_lost: true } : {}),
      ...(run.openedQueryLost.length ? { opened_query_lost: run.openedQueryLost } : {}),
      warnings: run.warnings,
    },
  };
}
