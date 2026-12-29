/** Distills an executed session history or JSONL log (record/run) into a secret-redacted draft Playbook. */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PlaybookError } from "../../core/errors.ts";
import type { HistoryEntry } from "../../core/types.ts";
import { type PlaybookMode, type PlaybookSpec, validatePlaybookId } from "./format.ts";
import { inferStructuredSteps } from "./steps.ts";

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
  warnings: string[];
}

const NOOP_CHECK_KINDS = new Set(["click", "click_box", "hover", "press"]);
const SKIP_KINDS = new Set(["missing", "stale", "wait", "answer"]);

function slugParamKey(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 24);
}

function cleanLabel(raw: unknown): string {
  return String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}

function stripUrlSecrets(rawUrl: string): { cleanUrl: string; domains: string[] } {
  const domains: string[] = [];
  let cleanUrl = rawUrl.trim();
  if (!cleanUrl) return { cleanUrl: "", domains };
  try {
    const u = new URL(cleanUrl);
    if ((u.protocol === "http:" || u.protocol === "https:") && u.host) {
      domains.push(u.host.toLowerCase());
    }
    // Strip query values and value-bearing hashes to avoid leaking personal/session data into Git playbooks
    u.search = "";
    if (u.hash.includes("=")) u.hash = "";
    cleanUrl = u.toString();
  } catch {
    const qIdx = cleanUrl.indexOf("?");
    if (qIdx >= 0) cleanUrl = cleanUrl.slice(0, qIdx);
  }
  return { cleanUrl, domains };
}

function pushUnique(list: string[], value: unknown, skipIf?: (s: string) => boolean): void {
  if (typeof value !== "string") return;
  const clean = value.trim();
  if (!clean || skipIf?.(clean) || list.includes(clean)) return;
  list.push(clean);
}

/** Builds the draft spec shared by every distiller; the start URL is stripped of query values here. */
function buildDraftSpec(
  id: string,
  source: { title?: string; startUrl: string; mode?: PlaybookMode; facts?: string[]; checks?: string[] },
  body: { params: Record<string, string>; steps: string[] },
): PlaybookSpec {
  const { cleanUrl, domains } = stripUrlSecrets(source.startUrl);
  return {
    id,
    title: source.title?.trim() || id,
    status: "draft",
    domains,
    allowed_domains: [],
    start_url: cleanUrl,
    mode: source.mode ?? "normal",
    facts: source.facts ?? [],
    params: body.params,
    steps: body.steps,
    step_specs: inferStructuredSteps(body.steps),
    checks: source.checks ?? [],
  };
}

/** Distills a session's executed history into a safe, secret-redacted draft playbook. */
export function distillFromHistory(options: {
  id: string;
  title?: string;
  startUrl: string;
  history: HistoryEntry[];
  valueLabels?: string[];
  facts?: string[];
  checks?: string[];
  mode?: PlaybookMode;
}): PlaybookSpec {
  const id = validatePlaybookId(options.id);
  const attempts = options.history.map((h) => h.attempt).filter((a): a is number => typeof a === "number");
  const maxAttempt = attempts.length ? Math.max(...attempts) : null;

  const params: Record<string, string> = {};
  const steps: string[] = [];
  let paramCounter = 1;
  let lastFillLabel: string | null = null;

  // The last press that was kept: a press with nothing to show for it, right after the same one that changed the page,
  // is a repeat that was needed (a counter the page does not display).
  let pressed: string | null = null;

  for (const entry of options.history) {
    if (maxAttempt !== null && typeof entry.attempt === "number" && entry.attempt !== maxAttempt) continue;
    const kind = String(entry.kind ?? "");
    if (!kind || SKIP_KINDS.has(kind)) continue;
    const label = cleanLabel(entry.action);
    const press = `${kind}|${label}`;
    if (entry.page_changed === false && NOOP_CHECK_KINDS.has(kind) && press !== pressed) continue;
    pressed = press;

    if (kind === "fill" || kind === "fill_box") {
      if (lastFillLabel !== null && lastFillLabel === label && label) continue;
      const paramKey = slugParamKey(label) || `value_${paramCounter++}`;
      params[paramKey] = `Value for ${label || paramKey}`;
      steps.push(`Fill "${label || paramKey}" with {${paramKey}}`);
      lastFillLabel = label;
    } else {
      lastFillLabel = null;
      if (kind === "click" || kind === "click_box") {
        if (label) steps.push(`Click "${label}"`);
      } else if (kind === "select") {
        if (label) steps.push(`Select "${label}"`);
      } else if (kind === "tab") {
        steps.push("Switch to the newly opened tab");
      } else if (kind === "human") {
        steps.push(`[person] ${label || "Complete manual step"}`);
      } else if (kind === "upload") {
        steps.push(`Upload file for "${label || "file"}"`);
      } else if (kind === "press") {
        steps.push(`Press "${label || "key"}"`);
      } else if (kind === "hover") {
        if (label) steps.push(`Hover "${label}"`);
      }
    }
  }
  for (const label of options.valueLabels ?? []) {
    const key = slugParamKey(label);
    if (key && !(key in params)) params[key] = `Value for ${label}`;
  }
  return buildDraftSpec(id, options, { params, steps });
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
  options: { title?: string; facts?: string[]; checks?: string[]; mode?: PlaybookMode },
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
    if (typeof ev.url === "string") {
      const { cleanUrl: visited } = stripUrlSecrets(ev.url);
      pushUnique(pagesVisited, visited);
    }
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
            // Collapse repeated fills on the same field without overwriting its param
            lastOp = op;
            continue;
          }
          const key = slugParamKey(label) || `value_${paramCounter++}`;
          params[key] = `Value for ${label || key}`;
          const stepText = `Fill "${label || key}" with {${key}}`;
          steps.push(stepText);
          lastFillStep = { label, index: steps.length - 1 };
        }
      } else {
        lastFillStep = null;
        // Recordings made before plain-area clicks were dropped carry them as role "none" with
        // the page's text as the label; no action on replay matches that, so they make no row.
        const unnamed = ev.role === "none";
        if (op === "select") {
          const value = cleanLabel(ev.value);
          const chosen = value && value !== "<redacted>" ? `${label} → ${value}` : label;
          if (chosen) steps.push(`Select "${chosen}"`);
        } else if (op === "toggle") {
          const state = ev.checked ? "checked" : "unchecked";
          if (label) steps.push(`Set "${label}" to ${state}`);
        } else if (op === "click") {
          if (label && !unnamed) steps.push(`Click "${label}"`);
        } else if (op === "press_enter") {
          if (!unnamed) steps.push(`Press Enter on "${label || "field"}"`);
        } else if (op === "submit") {
          if (lastOp !== "click" && lastOp !== "press_enter") {
            steps.push(`Submit form "${label || "form"}"`);
          }
        }
      }
      lastOp = op;
    } else if (ev.type === "tab") {
      lastFillStep = null;
      if (ev.change === "opened") {
        steps.push("Switch to the newly opened tab");
        lastOp = "tab";
      } else if (ev.change === "switched" && steps.length > 0) {
        const title = cleanLabel(ev.title);
        steps.push(`Switch to tab "${title || "tab"}"`);
        lastOp = "tab";
      }
    } else if (ev.type === "unsupported") {
      lastFillStep = null;
      unsupportedCount += 1;
      const reason = cleanLabel(ev.reason) || "operation";
      const label = cleanLabel(ev.label);
      steps.push(`[person] Handle unsupported ${reason}${label ? ` (${label})` : ""}`);
      lastOp = "unsupported";
    }
  }

  if (unsupportedCount > 0) {
    warnings.push(`Recording has ${unsupportedCount} unsupported operation(s) marked [person].`);
  }
  if (redactedCount > 0) {
    warnings.push(`Recording has ${redactedCount} redacted secret input(s) marked [person].`);
  }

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

function distillRunEvents(
  id: string,
  events: LogEvent[],
  options: { title?: string; facts?: string[]; checks?: string[]; mode?: PlaybookMode },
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

  for (const ev of events) {
    if ((ev.type === "page" || ev.type === "step") && typeof ev.url === "string") {
      const { cleanUrl: visited } = stripUrlSecrets(ev.url);
      pushUnique(pagesVisited, visited);
    }
    if (ev.type === "step") {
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

  const mode: PlaybookMode = options.mode ?? (runStart?.mode === "read_only" ? "read_only" : "normal");
  const title = options.title?.trim() || (typeof runStart?.goal === "string" ? runStart.goal.trim() : "") || id;
  const spec = distillFromHistory({
    id,
    title,
    startUrl: rawStartUrl,
    history,
    valueLabels,
    facts: options.facts,
    checks: options.checks,
    mode,
  });

  return {
    spec,
    summary: {
      source: "run",
      events_count: events.length,
      actions_count: history.length,
      unsupported_count: 0,
      redacted_count: 0,
      regions_used: regionsUsed,
      pages_visited: pagesVisited,
      ...(runStatus ? { run_status: runStatus } : {}),
      ...(verified !== undefined ? { verified } : {}),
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
  checks?: string[];
  mode?: PlaybookMode;
}): { spec: PlaybookSpec; summary: DistillSummary } {
  const id = validatePlaybookId(options.id);
  const events = parseLogEvents(options.logPath);
  const isRecord = events.some((e) => e.type === "record_start" || e.type === "action" || e.type === "unsupported");
  return isRecord ? distillRecordEvents(id, events, options) : distillRunEvents(id, events, options);
}
