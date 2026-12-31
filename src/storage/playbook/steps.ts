/**
 * Structured Playbook step, kind, stop_if, and output schemas, normalization, and TOML serialization.
 * Supports both structured `[[steps]]` tables and legacy string `steps = [...]` arrays (including `[person]`).
 */

import { PlaybookError } from "../../core/errors.ts";
import type { OnFail } from "../../core/types.ts";
import type { StopRule } from "../../core/types-v3.ts";
import { parseFallback, parseWaitMs } from "./validate.ts";

export type { StopRule };
export { parseFallback, parseWaitMs };

export type PlaybookKind = "workflow" | "e2e";
export type PlaybookFallback = "jev" | "none";
type PlaybookStepActor = "agent" | "human";
type PlaybookStepAction = "click" | "fill" | "select" | "upload" | "goto" | "stop" | "branch" | "checkpoint";
export type StopRuleInput = string | StopRule;

export interface PlaybookStep {
  id?: string;
  what: string;
  actor: PlaybookStepActor;
  action?: PlaybookStepAction;
  target?: string;
  role?: string;
  within?: string;
  value?: string;
  /** `action = "checkpoint"` only: what must hold. */
  expect?: string[];
  when?: string[];
  on_inconclusive?: "stop" | "skip";
  then_goto?: string;
  else_goto?: string;
  next?: string;
  reason?: string;
  wait_ms?: number;
  /** `action = "checkpoint"` only. */
  on_fail?: OnFail;
}

export type PlaybookStepInput = string | (Partial<PlaybookStep> & { what?: string });

export interface PlaybookOutput {
  fields?: string[];
  table?: boolean;
}

const VALID_ACTIONS = new Set<string>(["click", "fill", "select", "upload", "goto", "stop", "branch", "checkpoint"]);
const PERSON_PREFIX = /^\[person\]\s+/i;

function trimOrUndefined(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

/** One string or table is a list of one: dropping it would drop the condition or limit its author wrote. */
function asList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return typeof value === "string" || (typeof value === "object" && value !== null) ? [value] : [];
}

/** The texts of a list, or of one string. */
export function stringList(value: unknown): string[] {
  return asList(value)
    .map((v) => String(v).trim())
    .filter(Boolean);
}

function optionalList(value: unknown): string[] | undefined {
  const list = stringList(value);
  return list.length ? list : undefined;
}

/** Normalizes string shorthand or object entries into canonical StopRule objects. */
export function parseStopIf(raw: unknown): StopRule[] {
  const out: StopRule[] = [];
  for (const item of asList(raw)) {
    if (typeof item === "string") {
      const cond = item.trim();
      if (cond) out.push({ when: [cond], reason: `stop_if matched: ${cond}` });
      continue;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const when = stringList(rec.when);
    if (!when.length) continue;
    const id = trimOrUndefined(rec.id);
    const reason = trimOrUndefined(rec.reason);
    const onInconclusive =
      rec.on_inconclusive === "stop" || rec.on_inconclusive === "continue" ? rec.on_inconclusive : undefined;
    out.push({
      ...(id ? { id } : {}),
      when,
      ...(reason ? { reason } : {}),
      ...(onInconclusive ? { on_inconclusive: onInconclusive } : {}),
    });
  }
  return out;
}

function stepFromText(raw: string): PlaybookStep | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (PERSON_PREFIX.test(trimmed)) {
    const what = trimmed.replace(PERSON_PREFIX, "").trim();
    return what ? { what, actor: "human" } : null;
  }
  return { what: trimmed, actor: "agent" };
}

/** The optional fields of a structured step, apart from `what` and `actor`. */
function stepFields(rec: Record<string, unknown>) {
  const rawAction = trimOrUndefined(rec.action)?.toLowerCase();
  const action = rawAction && VALID_ACTIONS.has(rawAction) ? (rawAction as PlaybookStepAction) : undefined;
  const target = trimOrUndefined(rec.target);
  const role = trimOrUndefined(rec.role);
  const within = trimOrUndefined(rec.within);
  // TOML is typed: `value = 3` is the natural way to write a number.
  const value = ["string", "number", "bigint", "boolean"].includes(typeof rec.value) ? String(rec.value) : undefined;
  const id = trimOrUndefined(rec.id);
  // Dropping them would run the playbook without the verification its author wrote.
  if (rec.checks !== undefined || rawAction === "assert") {
    throw new PlaybookError(
      '`checks` and `action = "assert"` were removed: use `action = "checkpoint"` with `expect`.',
    );
  }
  const expect = action === "checkpoint" ? optionalList(rec.expect) : undefined;
  const on_fail = action === "checkpoint" ? (trimOrUndefined(rec.on_fail) as OnFail | undefined) : undefined;
  const when = optionalList(rec.when);
  const on_inconclusive: "skip" | "stop" | undefined =
    rec.on_inconclusive === "skip" || rec.on_inconclusive === "stop" ? rec.on_inconclusive : undefined;
  const then_goto = trimOrUndefined(rec.then_goto);
  const else_goto = trimOrUndefined(rec.else_goto);
  const next = trimOrUndefined(rec.next);
  const reason = trimOrUndefined(rec.reason);
  const wait_ms = rec.wait_ms !== undefined ? parseWaitMs(rec.wait_ms) : undefined;
  return {
    action,
    target,
    role,
    within,
    value,
    id,
    expect,
    on_fail,
    when,
    on_inconclusive,
    then_goto,
    else_goto,
    next,
    reason,
    wait_ms,
  };
}

/** The description of a step written without `what`; null when the step says nothing to describe. */
function describeStep(fields: ReturnType<typeof stepFields>): string | null {
  const { action, target, value, expect, when, reason } = fields;
  if (action === "checkpoint") return `Checkpoint ${expect?.join(", ") ?? ""}`.trim();
  if (action === "stop") return reason ? `Stop: ${reason}` : "Stop condition";
  if (action === "branch") return `Branch on ${when?.join(", ") ?? ""}`.trim();
  if (action && target) return `${action} "${target}"${value ? ` with ${value}` : ""}`;
  if (action === "goto" && value) return `Navigate to ${value}`;
  return null;
}

/** Normalizes a single string or structured step object into a canonical PlaybookStep. */
function normalizeStep(raw: unknown): PlaybookStep | null {
  if (typeof raw === "string") return stepFromText(raw);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const fields = stepFields(rec);

  let actor: PlaybookStepActor = rec.actor === "human" ? "human" : "agent";
  let what = trimOrUndefined(rec.what) ?? "";
  if (PERSON_PREFIX.test(what)) {
    actor = "human";
    what = what.replace(PERSON_PREFIX, "").trim();
  }
  if (!what) {
    const described = describeStep(fields);
    if (described === null) return null;
    what = described;
  }

  const { action, target, role, within, value, id, expect, on_fail, when, on_inconclusive } = fields;
  const { then_goto, else_goto, next, reason, wait_ms } = fields;
  return {
    ...(id ? { id } : {}),
    what,
    actor,
    ...(action ? { action } : {}),
    ...(target ? { target } : {}),
    ...(role ? { role } : {}),
    ...(within ? { within } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(expect ? { expect } : {}),
    ...(on_fail ? { on_fail } : {}),
    ...(when ? { when } : {}),
    ...(on_inconclusive ? { on_inconclusive } : {}),
    ...(then_goto ? { then_goto } : {}),
    ...(else_goto ? { else_goto } : {}),
    ...(next ? { next } : {}),
    ...(reason ? { reason } : {}),
    ...(wait_ms !== undefined ? { wait_ms } : {}),
  };
}

/** Parses either TOML `[[steps]]` table array or a `steps = [...]` string array. */
export function parseSteps(raw: unknown): PlaybookStep[] {
  const out: PlaybookStep[] = [];
  for (const item of asList(raw)) {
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
  return [
    step.what,
    step.target,
    step.role,
    step.within,
    step.value,
    step.reason,
    ...(step.when ?? []),
    ...(step.expect ?? []),
  ].filter((s): s is string => typeof s === "string" && s.length > 0);
}

/** Parses optional `[output]` section for Compact Receipt extraction. */
export function parseOutput(raw: unknown): PlaybookOutput | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const fields = optionalList(rec.fields);
  const table = typeof rec.table === "boolean" ? rec.table : undefined;
  if (!fields && table === undefined) return undefined;
  return { ...(fields ? { fields } : {}), ...(table !== undefined ? { table } : {}) };
}

/** Parses optional `kind` ("workflow" | "e2e"), defaulting to "workflow". */
export function parseKind(raw: unknown): PlaybookKind {
  return raw === "e2e" ? "e2e" : "workflow";
}

/** The checkpoint steps after the last action: what must hold at the end. `steps` is the rest. */
export function splitFinalCheckpoints<T extends { action?: string }>(all: T[]): { steps: T[]; finals: T[] } {
  let end = all.length;
  while (end > 0 && all[end - 1].action === "checkpoint") end -= 1;
  return { steps: all.slice(0, end), finals: all.slice(end) };
}
