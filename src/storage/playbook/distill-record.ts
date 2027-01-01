/** Turns a `playbook record` log into draft steps: one line per operation, secrets left to a person. */

import { type Distilled, type DistillOptions, type LogEvent, pushUnique } from "./distill-common.ts";
import { buildDraftSpec, cleanLabel, paramKeys, stripUrlSecrets } from "./distill-history.ts";

/** What the browser does by itself on Enter follows the key within this time; a person's next action does not. */
const SAME_KEY_MS = 500;

interface Recording {
  params: Record<string, string>;
  steps: string[];
  regionsUsed: string[];
  pagesVisited: string[];
  actionsCount: number;
  unsupportedCount: number;
  redactedCount: number;
  keyOf: ReturnType<typeof paramKeys>;
  /** The param of each filled field, by the name the recording writes for its value. */
  fields: Map<string, string>;
  lastOp: string | null;
  lastFillStep: { label: string; index: number } | null;
  /** The Enter key whose step is the last one so far. */
  enter: { at: number; label: string } | null;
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
  const key = rec.keyOf.fill(label);
  rec.params[key] = `Value for ${label || key}`;
  rec.fields.set(label || "value", key);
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

/**
 * The key is recorded before what it causes: the field's own change, and the press of the form's button (or of the
 * button in focus). The value was typed before the key, and the button's step does what the key did.
 */
function addAfterEnter(rec: Recording, ev: LogEvent, op: string, label: string): boolean {
  const { enter } = rec;
  if (!enter || !(Number(ev.at_ms) - enter.at <= SAME_KEY_MS)) return false;
  if (op === "click" && label && ev.role !== "none") {
    rec.steps.pop();
    return false;
  }
  if (op !== "fill" || label !== enter.label) return false;
  const key = rec.steps.pop() as string;
  const before = rec.steps.length;
  addFill(rec, ev, label);
  if (rec.steps.length > before && rec.steps.at(-1) === rec.steps.at(-2)) rec.steps.pop();
  rec.steps.push(key);
  rec.lastFillStep = null;
  return true;
}

function addAction(rec: Recording, ev: LogEvent): void {
  rec.actionsCount += 1;
  pushUnique(rec.regionsUsed, ev.region, (r) => r.includes("<redacted>"));
  const op = String(ev.operation ?? "");
  const label = cleanLabel(ev.label);
  if (addAfterEnter(rec, ev, op, label)) return;
  rec.enter = null;
  if (op === "fill") {
    addFill(rec, ev, label);
  } else {
    rec.lastFillStep = null;
    const line = stepLine(op, ev, label, rec.lastOp);
    if (line) rec.steps.push(line);
    if (line && op === "press_enter") rec.enter = { at: Number(ev.at_ms), label };
  }
  rec.lastOp = op;
}

function addTab(rec: Recording, ev: LogEvent): void {
  rec.lastFillStep = null;
  rec.enter = null;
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
  rec.enter = null;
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
    keyOf: paramKeys(),
    fields: new Map(),
    lastOp: null,
    lastFillStep: null,
    enter: null,
  };

  for (const ev of events) {
    if (typeof ev.url === "string") pushUnique(rec.pagesVisited, stripUrlSecrets(ev.url).cleanUrl);
    if (ev.type === "action") addAction(rec, ev);
    else if (ev.type === "tab") addTab(rec, ev);
    else if (ev.type === "unsupported") addUnsupported(rec, ev);
  }

  // The recording names a typed value by its field, wherever it shows up again; the draft names that param.
  // The key a fill step has just declared (`with {key}`) is already a param and is not renamed.
  const steps = rec.steps.map((step) =>
    step.replace(/(?<!^Fill ".*" with )\{([^{}]+)\}/g, (whole, name: string) => {
      const key = rec.fields.get(cleanLabel(name));
      if (key) return `{${key}}`;
      // A field without a label has no fill step to name: the value is asked for on its own.
      if (name === "value") rec.params.value ??= "Value for value";
      return whole;
    }),
  );

  return {
    spec: buildDraftSpec(id, { ...options, startUrl: rawStartUrl }, { params: rec.params, steps }),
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
