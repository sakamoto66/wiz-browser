/**
 * ControlRef identity for presses (docs/design/press-safety.md section 1): who a control is,
 * independent of the node number a re-render may change, plus the hashes a press record carries.
 */

import { createHash } from "node:crypto";
import { type Action, type ControlRef, MUTATING_PRESS_KINDS, type Page } from "../core/types.ts";
import { classifyActionRisk } from "./action-risk.ts";

export type PressEffect = "view" | "local" | "commit";

/** What the caller knows about one press beyond the action itself (for the press gate). */
export interface GateHints {
  score?: number;
  competingLabels?: string[];
  competingRefs?: ControlRef[];
  destructive?: number;
  playbookStep?: number;
  vision?: boolean;
  /** What the vision point landed on (tag or role); a fill_box not on an input is treated as a click. */
  boxTarget?: string | null;
  scan?: boolean;
  fastPath?: boolean;
  /** The arbiter path already ran its commit_check (value-guard.ts); do not ask twice. */
  commitCheckDone?: boolean;
  ref?: ControlRef;
}

/** Refuses a press before anything ran. The caller finishes the run with `outcome`. */
export class GateRefused extends Error {
  readonly outcome: string;
  readonly detail: string;
  constructor(outcome: string, detail: string) {
    super(detail);
    this.name = "GateRefused";
    this.outcome = outcome;
    this.detail = detail;
  }
}
const hashText = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 24);

export function goalHashOf(goal: string): string {
  return hashText(goal);
}

function fnv(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** A secret field by whole words, so `passengers` is not a password field (section 4). */
const SECRET_WORDS = new Set(["password", "passwd", "pwd", "passcode", "otp", "cvv", "cvc"]);
function isSecretField(action: Action | Record<string, unknown>): boolean {
  const joined = [action.role, action.type, action.label, action.placeholder].filter(Boolean).join(" ");
  if (/パスワード/.test(joined)) return true;
  const words = joined
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return words.some((w) => SECRET_WORDS.has(w));
}

function rawScopeOf(action: Action): string {
  for (const key of ["row_link", "row_heading", "context", "region"] as const) {
    const value = action[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/** Digits become `#` (a pressed "大人 2" changes), unless that would merge distinct scopes on this page. */
function normalizeScope(scope: string, page: Page): string {
  if (!scope || !/\d/.test(scope)) return scope;
  const normalized = scope.replace(/\d+/g, "#");
  const others = ((page.actions ?? []) as Action[])
    .map((a) => rawScopeOf(a))
    .filter((s) => s && s !== scope && s.replace(/\d+/g, "#") === normalized);
  return others.length ? scope : normalized;
}

/** The frame's document address shape, or "" for the top document. */
function frameShapeOf(action: Action, page: Page): string {
  const no = Number(action.frame ?? Math.floor(Number(action.node ?? 0) / 1_000_000));
  if (!Number.isInteger(no) || no === 0) return "";
  const key = (page.frame_keys as Record<string, unknown> | undefined)?.[String(no)];
  return Array.isArray(key) && typeof key[1] === "string" ? key[1] : "";
}

function documentIdOf(action: Action, page: Page): number {
  const no = Number(action.frame ?? Math.floor(Number(action.node ?? 0) / 1_000_000));
  const origin =
    Number.isInteger(no) && no !== 0
      ? ((page.frame_keys as Record<string, unknown> | undefined)?.[String(no)] as unknown[] | undefined)?.[0]
      : (page.page_key as unknown[] | undefined)?.[0];
  return origin === undefined || origin === null ? 0 : fnv(String(origin));
}

/** The identity of the control behind an observed action (section 1). */
export function controlRefOf(action: Action, page: Page): ControlRef {
  return {
    kind: String(action.kind ?? ""),
    role: String(action.role ?? ""),
    label: String(action.label ?? action.id ?? ""),
    scope: normalizeScope(rawScopeOf(action), page),
    frame: frameShapeOf(action, page),
    form: typeof action.form === "string" ? action.form : "",
    node: Number.isInteger(action.node) ? Number(action.node) : 0,
    documentId: documentIdOf(action, page),
  };
}

/** Node and document excluded: the same control after a re-render keeps this key. */
export function refKeyOf(ref: ControlRef): string {
  return JSON.stringify([ref.kind, ref.role, ref.label, ref.scope, ref.frame, ref.form]);
}

export type RefComparison = "same" | "different" | "unknown";

/** Whether a recorded scope still appears among this page's controls (raw or digit-normalized). */
function scopeStillPresent(scope: string, pageActions: Action[]): boolean {
  const page = { actions: pageActions } as Page;
  const normalized = normalizeScope(scope, page);
  return pageActions.some((x) => {
    const raw = rawScopeOf(x);
    return raw === scope || normalizeScope(raw, page) === scope || normalizeScope(raw, page) === normalized;
  });
}

/** A form with no id or name is numbered by its place on the page, which a form added above it shifts. */
const POSITIONAL_FORM_RE = /^#\d+$/;

/**
 * Whether two positional form ids may name the same form: across loads the numbers cannot be compared,
 * and within a load a recorded element that is gone may have been re-drawn under another number.
 */
function formsMayBeOne(a: ControlRef, b: ControlRef, pageActions?: Action[]): boolean {
  if (!POSITIONAL_FORM_RE.test(a.form) || !POSITIONAL_FORM_RE.test(b.form)) return false;
  return a.documentId !== b.documentId || !pageActions?.some((x) => x.node === a.node);
}

/**
 * Three-way identity (section 1). Same load and node decides "same" (the caller's freshness check has
 * already ruled out the node being replaced by another control). With `pageActions`, a scope-less pair
 * among same-named controls is "unknown" rather than "same".
 */
export function compareControlRef(a: ControlRef, b: ControlRef, pageActions?: Action[]): RefComparison {
  if (
    a.node !== 0 &&
    a.node === b.node &&
    a.documentId !== 0 &&
    a.documentId === b.documentId &&
    a.kind === b.kind &&
    a.label === b.label
  ) {
    return "same";
  }
  if (a.kind !== b.kind || a.role !== b.role || a.label !== b.label || a.frame !== b.frame) return "different";
  if (a.form === b.form) return compareScopes(a, b, pageActions);
  // Forms that cannot be told apart by number leave the scopes to decide, and never decide "same".
  if (!formsMayBeOne(a, b, pageActions)) return "different";
  return compareScopes(a, b, pageActions) === "different" ? "different" : "unknown";
}

/** The part of the identity that the row or region around two same-named controls decides. */
function compareScopes(a: ControlRef, b: ControlRef, pageActions?: Action[]): RefComparison {
  if (a.scope && b.scope) {
    if (a.scope === b.scope) return "same";
    // One side kept its digits only because a sibling row was there when it was read.
    if (a.scope.replace(/\d+/g, "#") === b.scope || b.scope.replace(/\d+/g, "#") === a.scope) return "unknown";
    // The recorded scope is gone from this page (the row text changed when the press landed, as in
    // section 1's "未申請" -> "申請済"): the same-named control may be the pressed one. Unknown.
    // A scope still present on the page keeps two existing rows "different".
    if (pageActions?.length && !scopeStillPresent(a.scope, pageActions)) return "unknown";
    return "different";
  }
  if (a.scope || b.scope) return "unknown";
  if (pageActions?.length) {
    const sameName = pageActions.filter(
      (x) => String(x.kind ?? "") === a.kind && String(x.label ?? "") === a.label && String(x.role ?? "") === a.role,
    );
    if (sameName.length >= 2) return "unknown";
  }
  return "same";
}

/** Today's tiers as press effects; stage 3 (PressEffect) replaces this mapping. */
export function pressEffectOf(action: Action | Record<string, unknown>): PressEffect {
  const kind = String(action.kind ?? "");
  if (kind === "upload") return "commit";
  if (kind === "fill_box") return "local";
  const tier = classifyActionRisk(action);
  return tier === 2 ? "commit" : tier === 1 ? "local" : "view";
}

export function isMutatingKind(kind: unknown): boolean {
  return MUTATING_PRESS_KINDS.has(String(kind ?? ""));
}

export function urlOf(page: Page): string {
  return String(page.url ?? "").split("#")[0] ?? "";
}

/**
 * `<field names>.<values>` of the same form's fields, null when sameness cannot be told (no form, a
 * secret, no fields, a capped observation). Both parts are independent of the observed order, which
 * changes with the scroll position.
 */
export function inputsHashOf(page: Page, ref: ControlRef): string | null {
  if (!ref.form || page.omitted_actions || page.omitted_beyond) return null;
  const fields = ((page.actions ?? []) as Action[]).filter(
    (a) => a.form === ref.form && (a.kind === "fill" || a.kind === "select") && frameShapeOf(a, page) === ref.frame,
  );
  if (!fields.length || fields.some((f) => isSecretField(f))) return null;
  // A select is observed once per option: one entry per element, named without the option.
  const byNode = new Map<unknown, [string, string]>();
  for (const f of fields) {
    const label = String(f.label ?? "");
    byNode.set(f.node ?? label, [
      f.kind === "select" ? (label.split(" → ")[0] ?? label) : label,
      String(f.kind === "select" ? (f.current_value ?? "") : (f.value ?? "")),
    ]);
  }
  const pairs = [...byNode.values()].map((pair) => JSON.stringify(pair)).sort();
  const names = [...byNode.values()].map(([label]) => label).sort();
  return `${hashText(JSON.stringify(names))}.${hashText(JSON.stringify(pairs))}`;
}

/** True only when the same set of fields is known to hold other values: anything less is not "known". */
export function inputsDiffer(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a !== b && a.split(".")[0] === b.split(".")[0];
}

export function valueHashOf(action: Action, text: string | null): string | null {
  if (isSecretField(action)) return null;
  return hashText(String(text ?? ""));
}
