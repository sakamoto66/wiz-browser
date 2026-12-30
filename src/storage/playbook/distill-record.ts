/** Turns a `playbook record` log into draft steps: one line per operation, secrets left to a person. */

import { type Distilled, type DistillOptions, type LogEvent, pushUnique } from "./distill-common.ts";
import { buildDraftSpec, cleanLabel, slugParamKey, stripUrlSecrets } from "./distill-history.ts";

interface Recording {
  params: Record<string, string>;
  steps: string[];
  regionsUsed: string[];
  pagesVisited: string[];
  actionsCount: number;
  unsupportedCount: number;
  redactedCount: number;
  paramCounter: number;
  lastOp: string | null;
  lastFillStep: { label: string; index: number } | null;
}

/** A field typed again keeps its one step; a redacted value becomes a `[person]` step. */
function addFill(rec: Recording, ev: LogEvent, label: string): void {
  if (ev.value === "<redacted>") {
    rec.redactedCount += 1;
    const stepText = `[person] Enter ${label || "secret value"}`;
    if (rec.steps[rec.steps.length - 1] !== stepText) rec.steps.push(stepText);
    rec.lastFillStep = null;
    return;
  }
  if (rec.lastFillStep && rec.lastFillStep.label === label && label) return;
  const key = slugParamKey(label) || `value_${rec.paramCounter++}`;
  rec.params[key] = `Value for ${label || key}`;
  rec.steps.push(`Fill "${label || key}" with {${key}}`);
  rec.lastFillStep = { label, index: rec.steps.length - 1 };
}

/** The step line for an operation other than a fill, if it gets one. */
function stepLine(op: string, ev: LogEvent, label: string, lastOp: string | null): string | null {
  const unnamed = ev.role === "none";
  if (op === "select") {
    const value = cleanLabel(ev.value);
    const chosen = value && value !== "<redacted>" ? `${label} → ${value}` : label;
    return chosen ? `Select "${chosen}"` : null;
  }
  if (op === "toggle") return label ? `Set "${label}" to ${ev.checked ? "checked" : "unchecked"}` : null;
  if (op === "click") return label && !unnamed ? `Click "${label}"` : null;
  if (op === "press_enter") return unnamed ? null : `Press Enter on "${label || "field"}"`;
  if (op === "submit" && lastOp !== "click" && lastOp !== "press_enter") return `Submit form "${label || "form"}"`;
  return null;
}

function addAction(rec: Recording, ev: LogEvent): void {
  rec.actionsCount += 1;
  pushUnique(rec.regionsUsed, ev.region, (r) => r.includes("<redacted>"));
  const op = String(ev.operation ?? "");
  const label = cleanLabel(ev.label);
  if (op === "fill") {
    addFill(rec, ev, label);
  } else {
    rec.lastFillStep = null;
    const line = stepLine(op, ev, label, rec.lastOp);
    if (line) rec.steps.push(line);
  }
  rec.lastOp = op;
}

function addTab(rec: Recording, ev: LogEvent): void {
  rec.lastFillStep = null;
  if (ev.change === "opened") {
    rec.steps.push("Switch to the newly opened tab");
    rec.lastOp = "tab";
  } else if (ev.change === "switched" && rec.steps.length > 0) {
    rec.steps.push(`Switch to tab "${cleanLabel(ev.title) || "tab"}"`);
    rec.lastOp = "tab";
  }
}

function addUnsupported(rec: Recording, ev: LogEvent): void {
  rec.lastFillStep = null;
  rec.unsupportedCount += 1;
  const label = cleanLabel(ev.label);
  const reason = cleanLabel(ev.reason) || "operation";
  rec.steps.push(`[person] Handle unsupported ${reason}${label ? ` (${label})` : ""}`);
  rec.lastOp = "unsupported";
}

function recordingWarnings({ unsupportedCount, redactedCount }: Recording): string[] {
  const warnings: string[] = [];
  if (unsupportedCount > 0)
    warnings.push(`Recording has ${unsupportedCount} unsupported operation(s) marked [person].`);
  if (redactedCount > 0) warnings.push(`Recording has ${redactedCount} redacted secret input(s) marked [person].`);
  return warnings;
}

export function distillRecordEvents(id: string, events: LogEvent[], options: DistillOptions): Distilled {
  const recordStart = events.find((e) => e.type === "record_start");
  const firstWithUrl = events.find((e) => typeof e.url === "string" && e.url.trim());
  const rawStartUrl = String(recordStart?.url ?? firstWithUrl?.url ?? "");

  const rec: Recording = {
    params: {},
    steps: [],
    regionsUsed: [],
    pagesVisited: [],
    actionsCount: 0,
    unsupportedCount: 0,
    redactedCount: 0,
    paramCounter: 1,
    lastOp: null,
    lastFillStep: null,
  };

  for (const ev of events) {
    if (typeof ev.url === "string") pushUnique(rec.pagesVisited, stripUrlSecrets(ev.url).cleanUrl);
    if (ev.type === "action") addAction(rec, ev);
    else if (ev.type === "tab") addTab(rec, ev);
    else if (ev.type === "unsupported") addUnsupported(rec, ev);
  }

  return {
    spec: buildDraftSpec(id, { ...options, startUrl: rawStartUrl }, { params: rec.params, steps: rec.steps }),
    summary: {
      source: "record",
      events_count: events.length,
      actions_count: rec.actionsCount,
      unsupported_count: rec.unsupportedCount,
      redacted_count: rec.redactedCount,
      regions_used: rec.regionsUsed,
      pages_visited: rec.pagesVisited,
      warnings: recordingWarnings(rec),
    },
  };
}
