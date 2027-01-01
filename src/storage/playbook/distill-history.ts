/** Distills an executed session history into a secret-redacted draft Playbook spec. */

import { maskStopRules } from "../../core/mask.ts";
import { Redactor } from "../../core/redactor.ts";
import type { Checkpoint, HistoryEntry, StopRule } from "../../core/types.ts";
import { redactUrl } from "../../core/url-shape.ts";
import { type PlaybookMode, type PlaybookSpec, validatePlaybookId } from "./format.ts";
import { inferStructuredSteps, type PlaybookStep, stepToSummary } from "./steps.ts";

const NOOP_CHECK_KINDS = new Set(["click", "click_box", "hover", "press"]);
const SKIP_KINDS = new Set(["missing", "stale", "wait", "answer"]);

function slugParamKey(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 24);
}

export function cleanLabel(raw: unknown): string {
  const label = String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return [...label].slice(0, 60).join("");
}

/** Gives each field label its own param key: two labels may shorten to the same one. A field without a label gets a new key each time. */
export function paramKeys(): { fill: (label: string) => string; value: (label: string) => string } {
  const byLabel = new Map<string, string>();
  const used = new Set<string>();
  const unclaimed = new Map<string, string>();
  let unnamed = 1;
  const add = (label: string): string => {
    const base = slugParamKey(label) || `value_${unnamed++}`;
    let key = base;
    for (let n = 2; used.has(key); n += 1) key = `${base}_${n}`;
    used.add(key);
    if (label) byLabel.set(label, key);
    return key;
  };
  return {
    fill: (label) => {
      const known = byLabel.get(label);
      if (known) return known;
      const key = add(label);
      const slug = slugParamKey(label);
      if (slug && !unclaimed.has(slug)) unclaimed.set(slug, key);
      return key;
    },
    // The host may name a field a little differently from the page ("Name" for "Name *"): same slug, same param.
    value: (label) => {
      const slug = slugParamKey(label);
      const key = byLabel.get(label) ?? unclaimed.get(slug) ?? add(label);
      byLabel.set(label, key);
      if (unclaimed.get(slug) === key) unclaimed.delete(slug);
      return key;
    },
  };
}

/** A query value that is nothing but `{name}` placeholders. */
const PARAM_VALUE = /^(\{[^{}"':]+\})+$/;

/** The URL with only the bare names and the parameter-valued parts of its query. */
function keepParamQuery(url: string): string {
  return url.replace(/\?[^#]*/, (query) => {
    const kept = query
      .slice(1)
      .split("&")
      .filter((part) => {
        const eq = part.indexOf("=");
        return part !== "" && (eq < 0 || eq === part.length - 1 || PARAM_VALUE.test(part.slice(eq + 1)));
      });
    return kept.length ? `?${kept.join("&")}` : "";
  });
}

/**
 * A draft URL (data-protection section 3): user info and hash values go and registered values
 * become `{name}`. A Playbook holds no personal data, so a query value that did not become a
 * parameter is dropped with its name.
 */
export function stripUrlSecrets(rawUrl: string, redactor?: Redactor): { cleanUrl: string; domains: string[] } {
  const domains: string[] = [];
  const trimmed = rawUrl.trim();
  if (!trimmed) return { cleanUrl: "", domains };
  try {
    const u = new URL(trimmed);
    if ((u.protocol === "http:" || u.protocol === "https:") && u.host) {
      domains.push(u.host.toLowerCase());
    }
  } catch {
    const masked = redactor ? redactor.text(trimmed) : trimmed;
    const qIdx = masked.indexOf("?");
    return { cleanUrl: qIdx >= 0 ? masked.slice(0, qIdx) : masked, domains };
  }
  const replaced = redactUrl(trimmed, "replace", redactor ?? new Redactor()) ?? trimmed;
  return { cleanUrl: keepParamQuery(replaced), domains };
}

/** Builds the draft spec shared by every distiller; the start URL goes through the URL shape here. */
export function buildDraftSpec(
  id: string,
  source: {
    title?: string;
    startUrl: string;
    mode?: PlaybookMode;
    facts?: string[];
    stop_if?: StopRule[];
    redactor?: Redactor;
  },
  body: { params: Record<string, string>; steps: string[]; step_specs?: PlaybookStep[] },
): PlaybookSpec {
  const { cleanUrl, domains } = stripUrlSecrets(source.startUrl, source.redactor);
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
function checkpointSteps(checkpoints: Checkpoint[], redactor?: Redactor): PlaybookStep[] {
  const mask = (text: string) => (redactor ? redactor.text(text) : text);
  return checkpoints.map(({ expect, on_fail, reason }) => {
    const maskedExpect = expect.map(mask);
    return {
      what: `Checkpoint ${maskedExpect.join(", ")}`,
      actor: "agent",
      action: "checkpoint",
      expect: maskedExpect,
      on_fail,
      ...(reason ? { reason: mask(reason) } : {}),
    };
  });
}

/** Every string in a step spec, renamed in place from `{label}` to `{param}` form. */
function renameStepStrings(spec: PlaybookStep, rename: (text: string) => string): void {
  for (const [key, value] of Object.entries(spec)) {
    if (typeof value === "string") spec[key as keyof PlaybookStep] = rename(value) as never;
    else if (Array.isArray(value)) {
      spec[key as keyof PlaybookStep] = value.map((entry) =>
        typeof entry === "string" ? rename(entry) : entry,
      ) as never;
    }
  }
}

/**
 * A masked title, step and condition names their value as `{label}`. Renames each to the key the fill steps use and
 * declares it as a param. Returns the title and the stop rules.
 */
function declareMaskedParams(
  title: string,
  specs: PlaybookStep[],
  stopIf: StopRule[],
  params: Record<string, string>,
  keys: Map<string, string>,
  keyFor: (label: string) => string | undefined,
): { title: string; stop_if: StopRule[]; rename: (text: string) => string } {
  const rename = (text: string): string => {
    const out = text.replace(/\{([^{}]+)\}/g, (whole, label: string) => {
      const key = keys.get(label) ?? keyFor(label);
      if (!key) return whole;
      params[key] ??= `Value for ${label}`;
      return `{${key}}`;
    });
    for (const [, key] of out.matchAll(/\{([A-Za-z_][A-Za-z0-9_-]*)\}/g)) params[key] ??= `Value for ${key}`;
    return out;
  };
  for (const spec of specs) renameStepStrings(spec, rename);
  return { title: rename(title), stop_if: maskStopRules(stopIf, rename), rename };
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
  /** Known values and secrets: step targets and URLs naming one become `{name}` parameters. */
  redactor?: Redactor;
}): PlaybookSpec {
  const redactor = options.redactor;
  const id = validatePlaybookId(options.id);
  const attempts = options.history.map((h) => h.attempt).filter((a): a is number => typeof a === "number");
  const maxAttempt = attempts.length ? Math.max(...attempts) : null;

  const params: Record<string, string> = {};
  const steps: string[] = [];
  const stepSpecs: PlaybookStep[] = [];
  const keyOf = paramKeys();
  let lastFillLabel: string | null = null;
  let pressed: string | null = null;
  // The page the steps so far lead to when it was opened by URL. A restart opens the start page, which needs no step.
  let opened: string | null = stripUrlSecrets(options.startUrl, redactor).cleanUrl;

  for (const entry of options.history) {
    if (maxAttempt !== null && typeof entry.attempt === "number" && entry.attempt !== maxAttempt) continue;
    const kind = String(entry.kind ?? "");
    if (kind === "checkpoint") {
      const expect = entry.expect?.map((c: unknown) => String(c).trim()).filter(Boolean) ?? [];
      if (expect.length) stepSpecs.push(...checkpointSteps([{ expect, on_fail: "stop" }], redactor));
      continue;
    }
    if (kind === "stop_if" || !kind || SKIP_KINDS.has(kind)) continue;
    if (kind === "goto") {
      const { cleanUrl } = stripUrlSecrets(String(entry.url ?? ""), redactor);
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
    // A press that only downloaded a file leaves the page as it was.
    const idle = entry.page_changed === false && !entry.downloads?.length;
    if (idle && NOOP_CHECK_KINDS.has(kind) && press !== pressed) continue;
    pressed = press;

    if (kind === "fill" || kind === "fill_box") {
      if (lastFillLabel !== null && lastFillLabel === label && label) continue;
      const paramKey = keyOf.fill(label);
      params[paramKey] = `Value for ${label || paramKey}`;
      const line = `Fill "${label || paramKey}" with {${paramKey}}`;
      steps.push(line);
      stepSpecs.push({ what: line, actor: "agent", action: "fill", target: label || paramKey, value: `{${paramKey}}` });
      lastFillLabel = label;
      continue;
    }
    lastFillLabel = null;
    // A step naming a known value by its label names the parameter instead (data-protection section 2).
    const named = redactor ? redactor.label(label) : label;
    if ((kind === "click" || kind === "click_box") && label) {
      const line = `Click "${named}"`;
      steps.push(line);
      stepSpecs.push({ what: line, actor: "agent", action: "click", target: named });
    } else if (kind === "select" && label) {
      const line = `Select "${named}"`;
      steps.push(line);
      const inferred = inferStructuredSteps([line])[0];
      if (inferred) stepSpecs.push(inferred);
    } else if (kind === "tab") {
      const line = "Switch to the newly opened tab";
      steps.push(line);
      stepSpecs.push({ what: line, actor: "agent" });
    } else if (kind === "human") {
      const line = `[person] ${named || "Complete manual step"}`;
      steps.push(line);
      stepSpecs.push({ what: named || "Complete manual step", actor: "human" });
    } else if (kind === "upload") {
      const line = `Upload file for "${named || "file"}"`;
      steps.push(line);
      stepSpecs.push({ what: line, actor: "agent" });
    } else if (kind === "press") {
      const line = `Press "${named || "key"}"`;
      steps.push(line);
      stepSpecs.push({ what: line, actor: "agent" });
    } else if (kind === "hover" && label) {
      const line = `Hover "${named}"`;
      steps.push(line);
      stepSpecs.push({ what: line, actor: "agent" });
    }
  }
  for (const step of checkpointSteps(options.checkpoints ?? [], redactor)) {
    steps.push(step.what);
    stepSpecs.push(step);
  }
  const valueKeys = new Map((options.valueLabels ?? []).map((label) => [label, keyOf.value(label)]));
  for (const [label, key] of valueKeys) {
    if (slugParamKey(label)) params[key] ??= `Value for ${label}`;
  }
  // A registered name that cannot be a param name as it is ("Family name") gets a key of its own.
  const names = redactor?.valueNames() ?? new Set<string>();
  const keyFor = (label: string) =>
    names.has(label) && !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(label) ? keyOf.value(label) : undefined;
  const title = options.title ?? "";
  const masked = declareMaskedParams(title, stepSpecs, options.stop_if ?? [], params, valueKeys, keyFor);
  const spec = buildDraftSpec(id, { ...options, ...masked }, { params, steps, step_specs: stepSpecs });
  spec.start_url = masked.rename(spec.start_url);
  // A parameter the start URL names is declared too, so the draft can be run with it.
  for (const match of spec.start_url.matchAll(/\{([A-Za-z_][A-Za-z0-9_-]*)\}/g)) {
    params[match[1]] ??= `Value for ${match[1]}`;
  }
  return spec;
}
