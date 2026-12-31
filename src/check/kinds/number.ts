/** number expectation: extracts and compares a numeric value from a form field or `label: value` text line. */

import { ExpectationError } from "../../core/errors.ts";
import { quote } from "../../core/format.ts";
import {
  compareNumber,
  hasObservedRegion,
  normalize,
  notVisible,
  PARAM_PLACEHOLDER_RE,
  PASSWORD_FIELD_RE,
  parseComparison,
  parseNormalizedNumber,
  regionNotFound,
  scopedRawLines,
  scopeElementsByRegion,
  textSeenWhole,
  unshownLines,
} from "../helpers.ts";
import type { EvalContext, ExpectationHandler, Outcome } from "../types.ts";

function extractLineValues(
  ctx: EvalContext,
  label: string,
  region?: string,
): { values: string[]; foundRegion: boolean } {
  const { lines, foundRegion } = scopedRawLines(ctx.page, region);
  if (region && !foundRegion) return { values: [], foundRegion: false };
  const values = lineValues(lines, label);
  return { values: values.length || region ? values : lineValues(unshownLines(ctx.page), label), foundRegion: true };
}

function lineValues(lines: string[], label: string): string[] {
  const target = normalize(label).toLowerCase();
  const matched: string[] = [];
  for (const rawLine of lines) {
    const line = normalize(rawLine);
    if (!line) continue;
    const lower = line.toLowerCase();
    for (const sep of [":", "："]) {
      const idx = lower.indexOf(sep);
      if (idx < 0) continue;
      const lhs = lower.slice(0, idx).trim();
      if (lhs === target) {
        matched.push(line.slice(idx + 1).trim());
      }
    }
    if (!line.includes(":") && !line.includes("：") && lower.startsWith(`${target} `)) {
      const rhs = line.slice(label.length).trim();
      if (rhs && parseNormalizedNumber(rhs) !== null) matched.push(rhs);
    }
  }
  return matched;
}

export const numberHandler: ExpectationHandler = {
  kind: "number",
  parse: (rest, raw, options) => {
    const { subject, op, expected } = parseComparison("number", rest, raw);
    if (parseNormalizedNumber(expected) === null && !(options?.allowParams && PARAM_PLACEHOLDER_RE.test(expected))) {
      throw new ExpectationError(`number expects a numeric target, got ${quote(raw)}`);
    }
    return { kind: "number", subject, op, expected, raw };
  },
  evaluate: (ctx, item): Outcome => {
    if (item.region && !hasObservedRegion(ctx.page, item.region)) return regionNotFound(item.region);
    const expectedNum = parseNormalizedNumber(item.expected ?? "");
    if (expectedNum === null) {
      return {
        verdict: "INCONCLUSIVE",
        reason: "not_numeric",
        evidence: `expected value ${quote(item.expected)} is not numeric`,
      };
    }

    const candidates: Array<{ raw: string; source: string }> = [];
    const pool = scopeElementsByRegion(ctx, item.region);
    for (const el of pool) {
      if (normalize(String(el.label ?? "")).toLowerCase() === item.subject.toLowerCase() && "value" in el) {
        if (PASSWORD_FIELD_RE.test(`${String(el.label ?? "")} ${String(el.type ?? "")}`)) {
          return {
            verdict: "INCONCLUSIVE",
            reason: "password_field",
            evidence: "password field values are never read",
          };
        }
        candidates.push({ raw: String(el.value ?? ""), source: `${el.role} [${el.index}]` });
      }
    }
    const lineRes = extractLineValues(ctx, item.subject, item.region);
    if (item.region && !lineRes.foundRegion && candidates.length === 0) return regionNotFound(item.region);
    for (const v of lineRes.values) candidates.push({ raw: v, source: "text" });

    if (candidates.length === 0) {
      return (ctx.whole || item.region) && textSeenWhole(ctx.page, item.region)
        ? {
            verdict: "INCONCLUSIVE",
            reason: "not_found",
            evidence: `no numeric value found for ${quote(item.subject)}`,
          }
        : notVisible(quote(item.subject));
    }

    const parsed = candidates.map((c) => ({ ...c, num: parseNormalizedNumber(c.raw) }));
    const valid = parsed.filter((c): c is { raw: string; source: string; num: number } => c.num !== null);
    if (valid.length === 0) {
      return {
        verdict: "INCONCLUSIVE",
        reason: "not_numeric",
        evidence: `value ${quote(candidates[0].raw)} for ${quote(item.subject)} is not numeric`,
      };
    }
    const uniqueNums = [...new Set(valid.map((v) => v.num))];
    if (uniqueNums.length > 1) {
      return {
        verdict: "INCONCLUSIVE",
        reason: "ambiguous",
        evidence: `multiple values for ${quote(item.subject)}: ${uniqueNums.join(", ")}`,
      };
    }
    const actual = uniqueNums[0];
    const op = item.op ?? "=";
    const ok = compareNumber(actual, op, expectedNum);
    return {
      verdict: ok ? "PASS" : "FAIL",
      evidence: `${ok ? "" : `expected ${op} ${expectedNum} `}observed ${actual} (from ${quote(valid[0].raw)})`,
    };
  },
};
