/** Distills an executed session history into a secret-redacted draft Playbook spec. */

import type { Checkpoint, HistoryEntry, StopRule } from "../../core/types.ts";
import { type PlaybookMode, type PlaybookSpec, validatePlaybookId } from "./format.ts";
import { inferStructuredSteps, type PlaybookStep, stepToSummary } from "./steps.ts";

const NOOP_CHECK_KINDS = new Set(["click", "click_box", "hover", "press"]);
const SKIP_KINDS = new Set(["missing", "stale", "wait", "answer"]);

export function slugParamKey(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 24);
}

export function cleanLabel(raw: unknown): string {
  return String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}

export function stripUrlSecrets(rawUrl: string): { cleanUrl: string; domains: string[] } {
  const domains: string[] = [];
  let cleanUrl = rawUrl.trim();
  if (!cleanUrl) return { cleanUrl: "", domains };
  try {
    const u = new URL(cleanUrl);
    if ((u.protocol === "http:" || u.protocol === "https:") && u.host) {
      domains.push(u.host.toLowerCase());
    }
    u.search = "";
    if (u.hash.includes("=")) u.hash = "";
    cleanUrl = u.toString();
  } catch {
    const qIdx = cleanUrl.indexOf("?");
    if (qIdx >= 0) cleanUrl = cleanUrl.slice(0, qIdx);
  }
  return { cleanUrl, domains };
}

/** Builds the draft spec shared by every distiller; the start URL is stripped of query values here. */
export function buildDraftSpec(
  id: string,
  source: {
    title?: string;
    startUrl: string;
    mode?: PlaybookMode;
    facts?: string[];
    checks?: string[];
    stop_if?: StopRule[];
  },
  body: { params: Record<string, string>; steps: string[]; step_specs?: PlaybookStep[] },
): PlaybookSpec {
  const { cleanUrl, domains } = stripUrlSecrets(source.startUrl);
  const stepSpecs = body.step_specs ?? inferStructuredSteps(body.steps);
  let checkStepCounter = 0;
  const withIds = stepSpecs.map((s) => {
    if (s.checks?.length && !s.id) {
      checkStepCounter += 1;
      return { ...s, id: `check_${checkStepCounter}` };
    }
    return s;
  });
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
    steps: withIds.map(stepToSummary),
    step_specs: withIds,
    checks: source.checks ?? [],
    stop_if: source.stop_if ?? [],
  };
}

function attachChecksToStep(stepSpecs: PlaybookStep[], rawChecks: string[]): void {
  if (!rawChecks.length) return;
  const last = stepSpecs[stepSpecs.length - 1];
  if (last && last.action !== "assert" && last.actor !== "human") {
    last.checks = [...new Set([...(last.checks ?? []), ...rawChecks])];
    return;
  }
  stepSpecs.push({
    what: `Assert ${rawChecks.join(", ")}`,
    actor: "agent",
    action: "assert",
    checks: [...new Set(rawChecks)],
  });
}

function parseStepChecks(entry: HistoryEntry): string[] {
  return Array.isArray(entry.checks) ? entry.checks.map((c) => String(c).trim()).filter(Boolean) : [];
}

/** Final checkpoints become checkpoint steps after the last action, keeping `on_fail` and `reason`. */
function checkpointSteps(checkpoints: Checkpoint[]): PlaybookStep[] {
  return checkpoints.map(({ expect, on_fail, reason }) => ({
    what: `Checkpoint ${expect.join(", ")}`,
    actor: "agent",
    action: "checkpoint",
    checks: [...expect],
    on_fail,
    ...(reason ? { reason } : {}),
  }));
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
  checkpoints?: Checkpoint[];
  stop_if?: StopRule[];
  mode?: PlaybookMode;
}): PlaybookSpec {
  const id = validatePlaybookId(options.id);
  const attempts = options.history.map((h) => h.attempt).filter((a): a is number => typeof a === "number");
  const maxAttempt = attempts.length ? Math.max(...attempts) : null;

  const params: Record<string, string> = {};
  const steps: string[] = [];
  const stepSpecs: PlaybookStep[] = [];
  let paramCounter = 1;
  let lastFillLabel: string | null = null;
  let pressed: string | null = null;

  for (const entry of options.history) {
    if (maxAttempt !== null && typeof entry.attempt === "number" && entry.attempt !== maxAttempt) continue;
    const kind = String(entry.kind ?? "");
    if (kind === "verify" || kind === "assert") {
      const checks = parseStepChecks(entry);
      if (checks.length) attachChecksToStep(stepSpecs, checks);
      continue;
    }
    if (kind === "stop_if" || !kind || SKIP_KINDS.has(kind)) continue;
    const label = cleanLabel(entry.action);
    const press = `${kind}|${label}`;
    if (entry.page_changed === false && NOOP_CHECK_KINDS.has(kind) && press !== pressed) continue;
    pressed = press;

    if (kind === "fill" || kind === "fill_box") {
      if (lastFillLabel !== null && lastFillLabel === label && label) continue;
      const paramKey = slugParamKey(label) || `value_${paramCounter++}`;
      params[paramKey] = `Value for ${label || paramKey}`;
      const line = `Fill "${label || paramKey}" with {${paramKey}}`;
      steps.push(line);
      stepSpecs.push({ what: line, actor: "agent", action: "fill", target: label || paramKey, value: `{${paramKey}}` });
      lastFillLabel = label;
      continue;
    }
    lastFillLabel = null;
    if ((kind === "click" || kind === "click_box") && label) {
      const line = `Click "${label}"`;
      steps.push(line);
      stepSpecs.push({ what: line, actor: "agent", action: "click", target: label });
    } else if (kind === "select" && label) {
      const line = `Select "${label}"`;
      steps.push(line);
      const inferred = inferStructuredSteps([line])[0];
      if (inferred) stepSpecs.push(inferred);
    } else if (kind === "tab") {
      const line = "Switch to the newly opened tab";
      steps.push(line);
      stepSpecs.push({ what: line, actor: "agent" });
    } else if (kind === "human") {
      const line = `[person] ${label || "Complete manual step"}`;
      steps.push(line);
      stepSpecs.push({ what: label || "Complete manual step", actor: "human" });
    } else if (kind === "upload") {
      const line = `Upload file for "${label || "file"}"`;
      steps.push(line);
      stepSpecs.push({ what: line, actor: "agent" });
    } else if (kind === "press") {
      const line = `Press "${label || "key"}"`;
      steps.push(line);
      stepSpecs.push({ what: line, actor: "agent" });
    } else if (kind === "hover" && label) {
      const line = `Hover "${label}"`;
      steps.push(line);
      stepSpecs.push({ what: line, actor: "agent" });
    }
  }
  for (const step of checkpointSteps(options.checkpoints ?? [])) {
    steps.push(step.what);
    stepSpecs.push(step);
  }
  for (const label of options.valueLabels ?? []) {
    const key = slugParamKey(label);
    if (key && !(key in params)) params[key] = `Value for ${label}`;
  }
  return buildDraftSpec(
    id,
    { ...options, checks: [...new Set(options.checks ?? [])] },
    { params, steps, step_specs: stepSpecs },
  );
}
