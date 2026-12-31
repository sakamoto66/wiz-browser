/** Value masking for run logs and distilled Playbooks: replaces typed values with `{label}`. */

import type { Checkpoint, StopRule, Value } from "./types.ts";

/** Shorter values would rewrite ordinary text ("2" in "2 guests"). */
const MIN_MASKED_CHARS = 2;

export type Mask = (text: string) => string;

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
export function masker(values: Value[]): Mask {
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

export function masked(value: unknown, mask: Mask): unknown {
  if (typeof value === "string") return mask(value);
  if (Array.isArray(value)) return value.map((entry) => masked(entry, mask));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, masked(entry, mask)]));
}

export function maskStopRules(rules: StopRule[], mask: Mask): StopRule[] {
  return rules.map((rule) => ({
    ...rule,
    when: rule.when.map(mask),
    ...(rule.reason ? { reason: mask(rule.reason) } : {}),
  }));
}

export function maskCheckpoints(checkpoints: Checkpoint[], mask: Mask): Checkpoint[] {
  return checkpoints.map((c) => ({
    expect: c.expect.map(mask),
    on_fail: c.on_fail,
    ...(c.reason ? { reason: mask(c.reason) } : {}),
  }));
}
