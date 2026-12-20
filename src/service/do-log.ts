/**
 * What the run log keeps of a `browser_do` call: the instructions the host agent sent and how the call ended.
 * Typed values are not logged, so where a text repeats one it is replaced by `{label}`.
 */

import type { AgentResult } from "../agent/index.ts";
import type { Recorder } from "../core/metrics.ts";
import type { Value } from "../core/types.ts";
import type { DoInput } from "./types.ts";

/** Shorter values would rewrite ordinary text ("2" in "2 guests"). */
const MIN_MASKED_CHARS = 2;

/** Checklist fields that name items or kinds, not text a value could be written into. */
const STRUCTURAL = new Set(["id", "requires", "exempt", "remove", "kind", "type", "actor"]);

type Mask = (text: string) => string;

/**
 * A value is not replaced inside a longer word or number: "on" stays in "done", "16" stays in "2016". A letter next
 * to a digit is a boundary, so "16GB" is still masked.
 */
function bounded(value: string): string {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const kind = (char: string) => (/[A-Za-z]/.test(char) ? "[A-Za-z]" : /[0-9]/.test(char) ? "[0-9]" : null);
  const [before, after] = [kind(value[0]), kind(value[value.length - 1])];
  return `${before ? `(?<!${before})` : ""}${escaped}${after ? `(?!${after})` : ""}`;
}

/** The first label given for a value wins, so parameter names come before field labels. */
function masker(values: Value[]): Mask {
  const names = new Map<string, string>();
  for (const { label, value } of values) {
    if ([...value].length >= MIN_MASKED_CHARS && !names.has(value)) names.set(value, label);
  }
  if (!names.size) return (text) => text;
  // One pass, longest first: a value inside another, or inside an inserted name, is not replaced again.
  const pattern = new RegExp(
    [...names.keys()]
      .sort((a, b) => b.length - a.length)
      .map(bounded)
      .join("|"),
    "g",
  );
  return (text) => text.replace(pattern, (value) => `{${names.get(value)}}`);
}

function masked(value: unknown, mask: Mask): unknown {
  if (typeof value === "string") return mask(value);
  if (Array.isArray(value)) return value.map((entry) => masked(entry, mask));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, STRUCTURAL.has(key) ? entry : masked(entry, mask)]),
  );
}

function maskFor(input: DoInput, planValues: Value[]): Mask {
  const given = (record?: Record<string, string>) =>
    Object.entries(record ?? {}).map(([label, value]) => ({ label, value: String(value) }));
  return masker([...given(input.params), ...given(input.values), ...planValues]);
}

export function recordHostInput(recorder: Recorder, attempt: number, input: DoInput, planValues: Value[]): void {
  const mask = maskFor(input, planValues);
  const labels = (record?: Record<string, string>) => (record ? Object.keys(record) : undefined);
  recorder.event("host_input", {
    attempt,
    playbook: input.playbook,
    checklist: masked(input.checklist, mask),
    checklist_edits: masked(input.checklist_edits, mask),
    value_labels: labels(input.values),
    param_names: labels(input.params),
    file_labels: labels(input.files),
    note: masked(input.note, mask),
    completed_items: input.completed_items,
    human_done: input.human_done,
    restart: input.restart,
  });
}

export function recordHostReply(
  recorder: Recorder,
  attempt: number,
  input: DoInput,
  planValues: Value[],
  result: AgentResult,
): void {
  recorder.event("host_reply", {
    attempt,
    outcome: result.outcome,
    detail: masked(result.detail, maskFor(input, planValues)),
    actions: result.actions,
  });
}
