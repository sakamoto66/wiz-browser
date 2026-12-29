/**
 * Structured Playbook v2.4 step, kind, and output schemas, normalization, and TOML serialization.
 * Supports both structured `[[steps]]` tables and legacy string `steps = [...]` arrays (including `[person]`).
 */

export type PlaybookKind = "workflow" | "e2e";
type PlaybookStepActor = "agent" | "human";
type PlaybookStepAction = "click" | "fill" | "select" | "upload" | "goto";

export interface PlaybookStep {
  id?: string;
  what: string;
  actor: PlaybookStepActor;
  action?: PlaybookStepAction;
  target?: string;
  role?: string;
  within?: string;
  value?: string;
  checks?: string[];
}

export type PlaybookStepInput = string | (Partial<PlaybookStep> & { what?: string });

export interface PlaybookOutput {
  fields?: string[];
  table?: boolean;
}

const VALID_ACTIONS = new Set<string>(["click", "fill", "select", "upload", "goto"]);
const PERSON_PREFIX = /^\[person\]\s+/i;

function trimOrUndefined(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value.map((v) => String(v).trim()).filter(Boolean);
  return list.length ? list : undefined;
}

/** Normalizes a single string or structured step object into a canonical PlaybookStep. */
function normalizeStep(raw: unknown): PlaybookStep | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (PERSON_PREFIX.test(trimmed)) {
      const what = trimmed.replace(PERSON_PREFIX, "").trim();
      return what ? { what, actor: "human" } : null;
    }
    return { what: trimmed, actor: "agent" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const rawWhat = trimOrUndefined(rec.what);
  const rawAction = trimOrUndefined(rec.action)?.toLowerCase();
  const action = rawAction && VALID_ACTIONS.has(rawAction) ? (rawAction as PlaybookStepAction) : undefined;
  const target = trimOrUndefined(rec.target);
  const role = trimOrUndefined(rec.role);
  const within = trimOrUndefined(rec.within);
  const value = typeof rec.value === "string" ? rec.value : undefined;
  const id = trimOrUndefined(rec.id);
  const checks = stringList(rec.checks);

  let actor: PlaybookStepActor = rec.actor === "human" ? "human" : "agent";
  let what = rawWhat ?? "";
  if (PERSON_PREFIX.test(what)) {
    actor = "human";
    what = what.replace(PERSON_PREFIX, "").trim();
  }
  if (!what) {
    if (action && target) what = `${action} "${target}"${value ? ` with ${value}` : ""}`;
    else if (action === "goto" && value) what = `Navigate to ${value}`;
    else return null;
  }

  return {
    ...(id ? { id } : {}),
    what,
    actor,
    ...(action ? { action } : {}),
    ...(target ? { target } : {}),
    ...(role ? { role } : {}),
    ...(within ? { within } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(checks ? { checks } : {}),
  };
}

/** Parses either TOML `[[steps]]` table array or legacy `steps = [...]` string array. */
export function parseSteps(raw: unknown): PlaybookStep[] {
  if (!Array.isArray(raw)) return [];
  const out: PlaybookStep[] = [];
  for (const item of raw) {
    const step = normalizeStep(item);
    if (step) out.push(step);
  }
  return out;
}

const DISTILL_FILL = /^Fill "(.+?)" with (.+)$/;
const DISTILL_CLICK = /^Click "(.+?)"$/;
const DISTILL_SELECT = /^Select "(.+?) → (.+?)"$/;

/** Infers structured Layer 3 Fast-Path fields from distilled step lines (preserving `[person]` human gates). */
export function inferStructuredSteps(steps: string[]): PlaybookStep[] {
  const out: PlaybookStep[] = [];
  for (const raw of steps) {
    const base = normalizeStep(raw);
    if (!base) continue;
    if (base.actor === "human") {
      out.push(base);
      continue;
    }
    const fill = DISTILL_FILL.exec(base.what);
    if (fill) {
      out.push({ ...base, action: "fill", target: fill[1], value: fill[2] });
      continue;
    }
    const click = DISTILL_CLICK.exec(base.what);
    if (click) {
      out.push({ ...base, action: "click", target: click[1] });
      continue;
    }
    const sel = DISTILL_SELECT.exec(base.what);
    if (sel) {
      out.push({ ...base, action: "select", target: sel[1], value: sel[2] });
      continue;
    }
    out.push(base);
  }
  return out;
}

/** Renders a PlaybookStep as a concise one-line summary (preserving `[person] ` prefix for human steps). */
export function stepToSummary(step: PlaybookStep): string {
  return step.actor === "human" ? `[person] ${step.what}` : step.what;
}

/** Extracts all strings within a step that may contain `{param}` placeholders. */
export function stepParamTexts(step: PlaybookStep): string[] {
  return [step.what, step.target, step.value, ...(step.checks ?? [])].filter(
    (s): s is string => typeof s === "string" && s.length > 0,
  );
}

/** True when a step carries structured fields beyond plain prose / `[person]`. */
function isStructuredStep(step: PlaybookStep): boolean {
  return Boolean(
    step.id ||
      step.action ||
      step.target ||
      step.role ||
      step.within ||
      step.value !== undefined ||
      step.checks?.length,
  );
}

/** Parses optional `[output]` section for Compact Receipt extraction. */
export function parseOutput(raw: unknown): PlaybookOutput | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const fields = stringList(rec.fields);
  const table = typeof rec.table === "boolean" ? rec.table : undefined;
  if (!fields && table === undefined) return undefined;
  return { ...(fields ? { fields } : {}), ...(table !== undefined ? { table } : {}) };
}

/** Parses optional `kind` ("workflow" | "e2e"), defaulting to "workflow". */
export function parseKind(raw: unknown): PlaybookKind {
  return raw === "e2e" ? "e2e" : "workflow";
}

function tomlStr(value: string): string {
  return JSON.stringify(value);
}

/** Serializes steps as `[[steps]]` when any step is structured, else compact `steps = [...]`. */
export function serializeSteps(lines: string[], steps: PlaybookStep[]): void {
  if (!steps.length) return;
  if (!steps.some(isStructuredStep)) {
    lines.push("", "steps = [");
    for (const s of steps) lines.push(`  ${tomlStr(stepToSummary(s))},`);
    lines.push("]");
    return;
  }
  for (const s of steps) {
    lines.push("", "[[steps]]");
    if (s.id) lines.push(`id = ${tomlStr(s.id)}`);
    lines.push(`what = ${tomlStr(s.what)}`);
    if (s.actor === "human") lines.push(`actor = "human"`);
    if (s.action) lines.push(`action = ${tomlStr(s.action)}`);
    if (s.target) lines.push(`target = ${tomlStr(s.target)}`);
    if (s.role) lines.push(`role = ${tomlStr(s.role)}`);
    if (s.within) lines.push(`within = ${tomlStr(s.within)}`);
    if (s.value !== undefined) lines.push(`value = ${tomlStr(s.value)}`);
    if (s.checks?.length) lines.push(`checks = [${s.checks.map(tomlStr).join(", ")}]`);
  }
}

/** Serializes optional `[output]` section into TOML lines. */
export function serializeOutput(lines: string[], output?: PlaybookOutput): void {
  if (!output || (!output.fields?.length && output.table === undefined)) return;
  lines.push("", "[output]");
  if (output.fields?.length) lines.push(`fields = [${output.fields.map(tomlStr).join(", ")}]`);
  if (output.table !== undefined) lines.push(`table = ${output.table ? "true" : "false"}`);
}
