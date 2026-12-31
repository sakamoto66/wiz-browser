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
    u.username = "";
    u.password = "";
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
    stop_if?: StopRule[];
  },
  body: { params: Record<string, string>; steps: string[]; step_specs?: PlaybookStep[] },
): PlaybookSpec {
  const { cleanUrl, domains } = stripUrlSecrets(source.startUrl);
  const specs = body.step_specs ?? inferStructuredSteps(body.steps);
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
    steps: specs.map(stepToSummary),
    step_specs: specs,
    stop_if: source.stop_if ?? [],
  };
}

/** Final checkpoints become checkpoint steps after the last action, keeping `on_fail` and `reason`. */
function checkpointSteps(checkpoints: Checkpoint[]): PlaybookStep[] {
  return checkpoints.map(({ expect, on_fail, reason }) => ({
    what: `Checkpoint ${expect.join(", ")}`,
    actor: "agent",
    action: "checkpoint",
    expect: [...expect],
    on_fail,
    ...(reason ? { reason } : {}),
  }));
}

/**
 * A masked title and masked checkpoint conditions name their value as `{label}`. Renames each to the key the fill
 * steps use and declares it as a param. Returns the title.
 */
function declareMaskedParams(
  title: string,
  specs: PlaybookStep[],
  params: Record<string, string>,
  valueLabels: string[],
): string {
  // A label with no ASCII letters or digits has no slug, and `fillParams` cannot substitute the label itself.
  const keys = new Map(valueLabels.map((label, n) => [label, slugParamKey(label) || `checked_${n + 1}`]));
  const rename = (text: string): string => {
    let out = text;
    for (const [label, key] of keys) {
      if (!out.includes(`{${label}}`)) continue;
      out = out.replaceAll(`{${label}}`, `{${key}}`);
      params[key] ??= `Value for ${label}`;
    }
    for (const [, key] of out.matchAll(/\{([A-Za-z_][A-Za-z0-9_-]*)\}/g)) params[key] ??= `Value for ${key}`;
    return out;
  };
  for (const spec of specs) {
    if (spec.action !== "checkpoint") continue;
    spec.expect = spec.expect?.map(rename);
    if (spec.reason) spec.reason = rename(spec.reason);
    spec.what = rename(spec.what);
  }
  return rename(title);
}

/** Distills a session's executed history into a safe, secret-redacted draft playbook. */
export function distillFromHistory(options: {
  id: string;
  title?: string;
  startUrl: string;
  history: HistoryEntry[];
  valueLabels?: string[];
  facts?: string[];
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
  // The page the steps so far lead to when it was opened by URL. A restart opens the start page, which needs no step.
  let opened: string | null = stripUrlSecrets(options.startUrl).cleanUrl;

  for (const entry of options.history) {
    if (maxAttempt !== null && typeof entry.attempt === "number" && entry.attempt !== maxAttempt) continue;
    const kind = String(entry.kind ?? "");
    if (kind === "checkpoint") {
      const expect = entry.expect?.map((c: unknown) => String(c).trim()).filter(Boolean) ?? [];
      if (expect.length) stepSpecs.push(...checkpointSteps([{ expect, on_fail: "stop" }]));
      continue;
    }
    if (kind === "stop_if" || !kind || SKIP_KINDS.has(kind)) continue;
    if (kind === "goto") {
      const { cleanUrl } = stripUrlSecrets(String(entry.url ?? ""));
      if (cleanUrl && cleanUrl !== opened) {
        const line = `Navigate to ${cleanUrl}`;
        steps.push(line);
        stepSpecs.push({ what: line, actor: "agent", action: "goto", value: cleanUrl });
      }
      opened = cleanUrl;
      lastFillLabel = null;
      pressed = null;
      continue;
    }
    opened = null;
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
  const title = declareMaskedParams(options.title ?? "", stepSpecs, params, options.valueLabels ?? []);
  return buildDraftSpec(id, { ...options, title }, { params, steps, step_specs: stepSpecs });
}
