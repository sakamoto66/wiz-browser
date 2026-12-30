/** Distills a JSONL log (record/run) or session history into a secret-redacted draft Playbook. */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PlaybookError } from "../../core/errors.ts";
import type { Checkpoint, HistoryEntry, StopRule } from "../../core/types.ts";
import { buildDraftSpec, cleanLabel, distillFromHistory, slugParamKey, stripUrlSecrets } from "./distill-history.ts";
import { type PlaybookMode, type PlaybookSpec, validatePlaybookId } from "./format.ts";

export { distillFromHistory };

export interface DistillSummary {
  source: "record" | "run";
  events_count: number;
  actions_count: number;
  unsupported_count: number;
  redacted_count: number;
  regions_used: string[];
  pages_visited: string[];
  run_status?: string;
  verified?: boolean | null;
  /** Buttons pressed only because the host allowed them in a read-only run. A read-only playbook refuses them. */
  allowed_controls_pressed?: string[];
  /** The start URL had query values, which are not saved. */
  start_query_lost?: boolean;
  /** Pages opened during the run by a URL with query values: they have no `goto` step. */
  opened_query_lost?: string[];
  warnings: string[];
}

function pushUnique(list: string[], value: unknown, skipIf?: (s: string) => boolean): void {
  if (typeof value !== "string") return;
  const clean = value.trim();
  if (!clean || skipIf?.(clean) || list.includes(clean)) return;
  list.push(clean);
}

// biome-ignore lint/suspicious/noExplicitAny: log lines are untyped JSON events.
type LogEvent = Record<string, any>;

function parseLogEvents(logPath: string): LogEvent[] {
  const abs = resolve(logPath);
  if (!existsSync(abs)) throw new PlaybookError(`Log file not found: ${logPath}`);
  const lines = readFileSync(abs, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const events: LogEvent[] = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) events.push(parsed as LogEvent);
    } catch {
      // Skip malformed partial lines
    }
  }
  if (!events.length) throw new PlaybookError(`Log file contains no valid events: ${logPath}`);
  return events;
}

function distillRecordEvents(
  id: string,
  events: LogEvent[],
  options: { title?: string; facts?: string[]; mode?: PlaybookMode },
): { spec: PlaybookSpec; summary: DistillSummary } {
  const recordStart = events.find((e) => e.type === "record_start");
  const firstWithUrl = events.find((e) => typeof e.url === "string" && e.url.trim());
  const rawStartUrl = String(recordStart?.url ?? firstWithUrl?.url ?? "");

  const params: Record<string, string> = {};
  const steps: string[] = [];
  const regionsUsed: string[] = [];
  const pagesVisited: string[] = [];
  const warnings: string[] = [];

  let actionsCount = 0;
  let unsupportedCount = 0;
  let redactedCount = 0;
  let paramCounter = 1;
  let lastOp: string | null = null;
  let lastFillStep: { label: string; index: number } | null = null;

  for (const ev of events) {
    if (typeof ev.url === "string") pushUnique(pagesVisited, stripUrlSecrets(ev.url).cleanUrl);
    if (ev.type === "action") {
      actionsCount += 1;
      pushUnique(regionsUsed, ev.region, (r) => r.includes("<redacted>"));
      const op = String(ev.operation ?? "");
      const label = cleanLabel(ev.label);
      if (op === "fill") {
        if (ev.value === "<redacted>") {
          redactedCount += 1;
          const stepText = `[person] Enter ${label || "secret value"}`;
          if (steps[steps.length - 1] !== stepText) steps.push(stepText);
          lastFillStep = null;
        } else {
          if (lastFillStep && lastFillStep.label === label && label) {
            lastOp = op;
            continue;
          }
          const key = slugParamKey(label) || `value_${paramCounter++}`;
          params[key] = `Value for ${label || key}`;
          steps.push(`Fill "${label || key}" with {${key}}`);
          lastFillStep = { label, index: steps.length - 1 };
        }
      } else {
        lastFillStep = null;
        const unnamed = ev.role === "none";
        if (op === "select") {
          const value = cleanLabel(ev.value);
          const chosen = value && value !== "<redacted>" ? `${label} → ${value}` : label;
          if (chosen) steps.push(`Select "${chosen}"`);
        } else if (op === "toggle") {
          if (label) steps.push(`Set "${label}" to ${ev.checked ? "checked" : "unchecked"}`);
        } else if (op === "click") {
          if (label && !unnamed) steps.push(`Click "${label}"`);
        } else if (op === "press_enter") {
          if (!unnamed) steps.push(`Press Enter on "${label || "field"}"`);
        } else if (op === "submit" && lastOp !== "click" && lastOp !== "press_enter") {
          steps.push(`Submit form "${label || "form"}"`);
        }
      }
      lastOp = op;
    } else if (ev.type === "tab") {
      lastFillStep = null;
      if (ev.change === "opened") {
        steps.push("Switch to the newly opened tab");
        lastOp = "tab";
      } else if (ev.change === "switched" && steps.length > 0) {
        steps.push(`Switch to tab "${cleanLabel(ev.title) || "tab"}"`);
        lastOp = "tab";
      }
    } else if (ev.type === "unsupported") {
      lastFillStep = null;
      unsupportedCount += 1;
      const label = cleanLabel(ev.label);
      steps.push(`[person] Handle unsupported ${cleanLabel(ev.reason) || "operation"}${label ? ` (${label})` : ""}`);
      lastOp = "unsupported";
    }
  }

  if (unsupportedCount > 0)
    warnings.push(`Recording has ${unsupportedCount} unsupported operation(s) marked [person].`);
  if (redactedCount > 0) warnings.push(`Recording has ${redactedCount} redacted secret input(s) marked [person].`);

  return {
    spec: buildDraftSpec(id, { ...options, startUrl: rawStartUrl }, { params, steps }),
    summary: {
      source: "record",
      events_count: events.length,
      actions_count: actionsCount,
      unsupported_count: unsupportedCount,
      redacted_count: redactedCount,
      regions_used: regionsUsed,
      pages_visited: pagesVisited,
      warnings,
    },
  };
}

/** Button names compared as the read-only rule compares them. */
const controlKey = (name: unknown): string =>
  String(name ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/**
 * What an allowed button's name can match. A typed value in it was logged as `{label}`, which stands for any text, so a
 * match through one only suggests that the button is the allowed one.
 */
function controlPattern(name: unknown): RegExp {
  const parts = controlKey(name).split(/\{[^{}]+\}/);
  return new RegExp(`^${parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".+")}$`);
}

/** True when saving this URL would drop what picks the page: the log has no query values, so they cannot be kept. */
function losesQuery(url: string): boolean {
  const parsed = URL.canParse(url) ? new URL(url) : null;
  return Boolean(parsed && (parsed.search || parsed.hash.includes("redacted")));
}

function distillRunEvents(
  id: string,
  events: LogEvent[],
  options: { title?: string; facts?: string[]; mode?: PlaybookMode },
): { spec: PlaybookSpec; summary: DistillSummary } {
  const runStart = events.find((e) => e.type === "run_start");
  const runEnd = [...events].reverse().find((e) => e.type === "run_end");
  const firstPage = events.find((e) => e.type === "page" && typeof e.url === "string");
  const rawStartUrl = String(runStart?.url ?? firstPage?.url ?? "");

  const stepResults = new Map<number, boolean>();
  for (const ev of events) {
    if (ev.type === "step_result" && typeof ev.step === "number" && typeof ev.page_changed === "boolean") {
      stepResults.set(ev.step, ev.page_changed);
    }
  }

  const history: HistoryEntry[] = [];
  const valueLabels: string[] = [];
  const regionsUsed: string[] = [];
  const pagesVisited: string[] = [];
  const warnings: string[] = [];
  const derivedStopIf: StopRule[] = [];
  // The last call's final checkpoints that held. Their conditions are also in its `verify` event.
  let checkpoints: Checkpoint[] = [];
  const allowedControls: { name: string; pattern: RegExp }[] = [];
  const maybeAllowed: string[] = [];
  const openedQueryLost: string[] = [];
  const allowedPressed: string[] = [];

  for (const ev of events) {
    if ((ev.type === "page" || ev.type === "step") && typeof ev.url === "string") {
      pushUnique(pagesVisited, stripUrlSecrets(ev.url).cleanUrl);
    }
    if (ev.type === "checkpoints" && Array.isArray(ev.passed)) {
      checkpoints = ev.passed as Checkpoint[];
    }
    if (ev.type === "host_input") {
      if (typeof ev.url === "string") {
        if (ev.url === rawStartUrl || !losesQuery(ev.url)) {
          history.push({ attempt: ev.attempt, kind: "goto", url: ev.url });
        } else {
          const page = stripUrlSecrets(ev.url).cleanUrl;
          pushUnique(openedQueryLost, page);
          pushUnique(
            warnings,
            `The run opened ${page} with query values, which are not saved: add that \`goto\` step.`,
          );
        }
      }
      if (Array.isArray(ev.allow_controls)) {
        allowedControls.push(...ev.allow_controls.map((n) => ({ name: controlKey(n), pattern: controlPattern(n) })));
      }
    }
    if (ev.type === "step") {
      if (runStart?.mode === "read_only") {
        const pressed = controlKey(ev.action);
        if (allowedControls.some((one) => one.name === pressed)) pushUnique(allowedPressed, ev.action);
        else if (allowedControls.some((one) => one.pattern.test(pressed))) pushUnique(maybeAllowed, ev.action);
      }
      pushUnique(regionsUsed, ev.region, (r) => r.includes("<redacted>"));
      if (typeof ev.value === "string" && ev.value.trim()) valueLabels.push(ev.value.trim());
      history.push({
        step: ev.step,
        attempt: ev.attempt,
        kind: ev.kind,
        operation: ev.operation,
        action: ev.action,
        url: ev.url,
        page_changed:
          typeof ev.page_changed === "boolean"
            ? ev.page_changed
            : typeof ev.step === "number"
              ? (stepResults.get(ev.step) ?? null)
              : null,
      });
    } else if (ev.type === "checkpoint" && ev.verdict === "PASS" && Array.isArray(ev.expect)) {
      history.push({ step: ev.step, attempt: ev.attempt, kind: "checkpoint", expect: ev.expect });
    } else if (ev.type === "run_start" && Array.isArray(ev.stop_if)) {
      for (const r of ev.stop_if) {
        if (r && typeof r === "object" && Array.isArray(r.when) && r.when.length) derivedStopIf.push(r as StopRule);
      }
    } else if ((ev.type === "escalation" || ev.type === "attempt_end") && typeof ev.reason === "string") {
      pushUnique(warnings, `${ev.type}: ${ev.reason}`);
    } else if (ev.type === "jev_failed" || ev.type === "error") {
      const msg = typeof ev.message === "string" ? ev.message : typeof ev.error === "string" ? ev.error : ev.type;
      pushUnique(warnings, `${ev.type}: ${msg}`);
    }
  }

  const runStatus = typeof runEnd?.status === "string" ? runEnd.status : undefined;
  const verified = runEnd && "verified" in runEnd ? (runEnd.verified as boolean | null) : undefined;
  if (runStatus && runStatus !== "done") {
    warnings.push(`Run ended with status="${runStatus}"${runEnd?.reason ? ` (${String(runEnd.reason)})` : ""}.`);
  }
  if (verified === false) {
    warnings.push("Run ended with verified=false; review carefully before saving or approving.");
  }

  if (allowedPressed.length) {
    warnings.push(
      `A read-only playbook refuses these buttons, which the run was allowed: ${allowedPressed.join(", ")}.`,
    );
  }

  if (maybeAllowed.length) {
    warnings.push(
      `Check the mode: a read-only playbook may refuse these buttons, which the run may have been allowed: ${maybeAllowed.join(", ")}.`,
    );
  }

  const mode: PlaybookMode = options.mode ?? (runStart?.mode === "read_only" ? "read_only" : "normal");
  const title = options.title?.trim() || (typeof runStart?.goal === "string" ? runStart.goal.trim() : "") || id;
  const spec = distillFromHistory({
    id,
    title,
    startUrl: rawStartUrl,
    history,
    valueLabels,
    facts: options.facts,
    checkpoints,
    stop_if: derivedStopIf,
    mode,
  });

  return {
    spec,
    summary: {
      source: "run",
      events_count: events.length,
      actions_count: history.filter((h) => h.kind !== "goto").length,
      unsupported_count: 0,
      redacted_count: 0,
      regions_used: regionsUsed,
      pages_visited: pagesVisited,
      ...(runStatus ? { run_status: runStatus } : {}),
      ...(verified !== undefined ? { verified } : {}),
      ...(allowedPressed.length ? { allowed_controls_pressed: allowedPressed } : {}),
      ...(losesQuery(rawStartUrl) ? { start_query_lost: true } : {}),
      ...(openedQueryLost.length ? { opened_query_lost: openedQueryLost } : {}),
      warnings,
    },
  };
}

/** Distills a recording log (`playbook record`) or execution run log (`runs/*.jsonl`) into a draft Playbook. */
export function distillFromLog(options: {
  id: string;
  title?: string;
  logPath: string;
  facts?: string[];
  mode?: PlaybookMode;
}): { spec: PlaybookSpec; summary: DistillSummary } {
  const id = validatePlaybookId(options.id);
  const events = parseLogEvents(options.logPath);
  const isRecord = events.some((e) => e.type === "record_start" || e.type === "action" || e.type === "unsupported");
  return isRecord ? distillRecordEvents(id, events, options) : distillRunEvents(id, events, options);
}
