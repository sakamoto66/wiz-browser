/**
 * What every model-driven arm shares: the action space, model state builder, and choice resolver.
 *
 * Adapted from jev-ultrafast (MIT); see THIRD_PARTY_LICENSE_jev-ultrafast.txt.
 */

import { optionLabel, quote } from "../core/format.ts";
import {
  type Action,
  Decision,
  type HistoryEntry,
  type Page,
  type Plan,
  PolicyError,
  type Value,
} from "../core/types.ts";

export const OPERATIONS: Record<string, string> = {
  click: "CLICK",
  hover: "HOVER",
  fill: "TYPE_TEXT",
  upload: "UPLOAD_FILE",
  select: "SELECT",
};

const TERMINAL_OPERATIONS = new Set(["DONE", "NEEDS_HUMAN", "BLOCKED", "ESCALATE"]);
const HISTORY_LIMIT = 40;

// biome-ignore lint/suspicious/noExplicitAny: elements mirror the observed actions' fields.
export type Element = Record<string, any>;
/** operation -> target index -> action. Maps keep the observed order; "2" may come before "1". */
export type Targets = Map<string, Map<string, Action>>;
export type Controls = Map<string, Action>;

/** One index per observed element; each operation has its own valid target choices. */
export function actionSpace(actions: Action[]): [Element[], Targets, Controls] {
  const elements: Element[] = [];
  const indices = new Map<unknown, string>();
  const targets: Targets = new Map();
  const controls: Controls = new Map();
  for (const action of actions) {
    const kind = action.kind;
    if (!(kind in OPERATIONS)) {
      controls.set(String(action.id).toUpperCase(), action);
      continue;
    }
    const node = action.node;
    if (!indices.has(node)) {
      const index = String(elements.length + 1);
      indices.set(node, index);
      const element: Element = {};
      for (const key of [
        "role",
        "value",
        "placeholder",
        "pattern",
        "checked",
        "selected",
        "expanded",
        "at",
        "context",
        "code_editor",
      ]) {
        if (key in action) element[key] = action[key];
      }
      element.index = index;
      element.label = String(action.label).split(" → ")[0];
      element.operations = [];
      if (kind === "select") {
        element.value = "current_value" in action ? action.current_value : "";
        element.options = [];
      }
      elements.push(element);
    }
    const index = indices.get(node) as string;
    const operation = OPERATIONS[kind];
    const element = elements[Number(index) - 1];
    if (!element.operations.includes(operation)) element.operations.push(operation);
    let target = index;
    if (kind === "select") {
      target = `${index}:${element.options.length + 1}`;
      element.options.push({ index: target, label: action.label, value: action.value });
    }
    if (!targets.has(operation)) targets.set(operation, new Map());
    const choices = targets.get(operation) as Map<string, Action>;
    choices.set(target, action); // Like a dict: a repeated target keeps its place and takes the later action.
  }
  return [elements, targets, controls];
}

/** Pixels of page outside the viewport. Only visible elements are offered, so this says more exists. */
export function offscreen(page: Page): { above_px: number; below_px: number } {
  const scroll = page.scroll || {};
  const height = page.h || 0;
  const y = "y" in scroll ? scroll.y : 0;
  const total = "height" in scroll ? scroll.height : 0;
  const above = Math.round(y);
  const below = height ? Math.max(0, Math.round(total - y - height)) : 0;
  return { above_px: above, below_px: below };
}

/** Compact one-line representation of an element for Jev's state.elements, keeping all non-empty attributes. */
function compactElement(element: Element): string {
  const parts: string[] = [`[${element.index}]`];
  if (element.role) parts.push(String(element.role));
  parts.push(JSON.stringify(String(element.label ?? "")));
  const editable =
    Array.isArray(element.operations) &&
    (element.operations.includes("TYPE_TEXT") || element.operations.includes("SELECT"));
  if ("value" in element && (element.value !== "" || editable)) {
    parts.push(`value=${JSON.stringify(String(element.value ?? ""))}`);
  }
  for (const key of ["placeholder", "pattern", "at", "context"]) {
    if (key in element && element[key] !== "" && element[key] !== null && element[key] !== undefined) {
      parts.push(`${key}=${JSON.stringify(String(element[key]))}`);
    }
  }
  for (const key of ["checked", "selected", "expanded"]) {
    if (key in element && element[key] !== null && element[key] !== undefined) {
      parts.push(`${key}=${String(element[key])}`);
    }
  }
  if ("options" in element && Array.isArray(element.options)) {
    const opts = element.options.map((o: { index: string; label: string }) => `${o.index}:${optionLabel(o.label)}`);
    parts.push(`options=[${opts.join(", ")}]`);
  }
  if (Array.isArray(element.operations) && element.operations.length > 0) {
    parts.push(`(${element.operations.join(",")})`);
  }
  return parts.join(" ");
}

/** The goal Jev works toward. */
function jevGoal(plan: Plan): string {
  return plan.goal;
}

const PASSWORD_ACTION_RE = /password|passwd|パスワード/i;

/**
 * The history as a model sees it. An upload's text is the file's path: the model gets the label only, or nothing
 * when the plan no longer names it. Text typed into a password field is never included.
 */
export function shownHistory(
  history: HistoryEntry[],
  files: Value[] | undefined,
  pageUrl: unknown,
): Record<string, unknown>[] {
  return history.slice(-HISTORY_LIMIT).map((h) => {
    const entry: Record<string, unknown> = {
      attempt: h.attempt ?? null,
      action: h.action ?? null,
      kind: h.kind ?? null,
      page_changed: h.page_changed ?? null,
    };
    let text = h.kind === "upload" ? (files?.find((file) => file.value === h.text)?.label ?? null) : (h.text ?? null);
    if (h.kind === "fill" && PASSWORD_ACTION_RE.test(String(h.action ?? ""))) text = null;
    if (text !== null) entry.text = text;
    if (h.url != null && h.url !== pageUrl) entry.url = h.url;
    return entry;
  });
}

/** `elements` is the page's action space, for a caller that has already built it. */
export function modelState(
  page: Page,
  history: HistoryEntry[],
  plan: Plan,
  elements: Element[] = actionSpace(page.actions)[0],
): Record<string, unknown> {
  const state: Record<string, unknown> = {};
  if (plan.service) {
    state.service = {
      description: plan.service.description ?? "",
      facts: [...(plan.service.facts ?? [])],
    };
  }
  state.plan = {
    goal: jevGoal(plan),
    attempt: plan.attempt ?? 1,
    notes_from_earlier_attempts: plan.notes ?? [],
  };
  if (plan.instructions?.length) (state.plan as Record<string, unknown>).host_agent_instructions = plan.instructions;
  const shown: Record<string, unknown> = { url: page.url, title: page.title, text: page.text };
  shown.offscreen = offscreen(page);
  if (page.status) shown.status = page.status;
  if (page.tabs) shown.tabs = page.tabs;
  if (page.regions?.length) shown.regions = page.regions;
  if (page.read) shown.read = { text: page.read.text, chars: page.read.chars };
  if (page.offscreen_tables) {
    shown.offscreen_tables = { text: page.offscreen_tables.text, chars: page.offscreen_tables.chars };
  }
  if (page.hidden_elements) shown.hidden_elements = page.hidden_elements;
  state.page = shown;
  state.elements = elements.map(compactElement);
  state.action_history = shownHistory(history, plan.files, page.url);
  return state;
}

/** Map a model's choice to an observed action. Anything else is rejected, not repaired. */
export function resolve(page: Page, operation: string, target: string | null | undefined): Decision {
  if (TERMINAL_OPERATIONS.has(operation)) return new Decision(operation);
  const [, targets, controls] = actionSpace(page.actions);
  const control = controls.get(operation);
  if (control) return new Decision(operation, control);
  const choices = targets.get(operation);
  if (!choices) throw new PolicyError(`Operation ${quote(operation)} is unavailable; no action executed.`);
  const action = target === null || target === undefined ? undefined : choices.get(target);
  if (!action)
    throw new PolicyError(`Target ${quote(target ?? null)} is invalid for ${operation}; no action executed.`);
  return new Decision(operation, action);
}
