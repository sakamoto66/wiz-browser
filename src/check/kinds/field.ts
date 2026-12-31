/** field, field-contains, checked, exists, and enabled expectations. */

import { ExpectationError } from "../../core/errors.ts";
import { quote } from "../../core/format.ts";
import {
  actionMatchesRegion,
  compareNumber,
  hasObservedRegion,
  normalize,
  notVisible,
  omitsControls,
  PARAM_PLACEHOLDER_RE,
  PASSWORD_FIELD_RE,
  parseComparison,
  parseKeyValue,
  parseNormalizedNumber,
  regionNotFound,
  scopeElementsByRegion,
} from "../helpers.ts";
import type { EvalContext, Expectation, ExpectationHandler, Outcome } from "../types.ts";

function evaluateControl(ctx: EvalContext, item: Expectation, key: "value" | "checked"): Outcome {
  if (item.region && !hasObservedRegion(ctx.page, item.region)) return regionNotFound(item.region);
  const pool = scopeElementsByRegion(ctx, item.region);
  const found = pool.filter((element) => normalize(String(element.label)) === item.subject && key in element);
  if (found.length === 0) {
    return { verdict: "INCONCLUSIVE", reason: "not_found", evidence: `no observed field ${quote(item.subject)}` };
  }
  if (found.length > 1) {
    const where = found.map((element) => `[${element.index}] ${quote(element[key])}`).join(", ");
    return { verdict: "INCONCLUSIVE", reason: "ambiguous", evidence: `${found.length} fields: ${where}` };
  }
  const [element] = found;
  if (key === "value" && PASSWORD_FIELD_RE.test(`${String(element.label ?? "")} ${String(element.type ?? "")}`)) {
    return { verdict: "INCONCLUSIVE", reason: "password_field", evidence: "password field values are never read" };
  }
  const observed = String(element[key]);
  if (key === "value" && item.op === "!=") {
    const same = observed === item.expected || observed === item.expected?.trim();
    return {
      verdict: same ? "FAIL" : "PASS",
      evidence: `${same ? `expected != ${quote(item.expected)} ` : ""}observed ${quote(observed)} (${element.role} [${element.index}])`,
    };
  }
  if (key === "value" && item.op && item.op !== "=") {
    const actualNum = parseNormalizedNumber(observed);
    const expectedNum = parseNormalizedNumber(item.expected ?? "");
    if (actualNum === null || expectedNum === null) {
      return {
        verdict: "INCONCLUSIVE",
        reason: "not_numeric",
        evidence: `cannot compare ${quote(observed)} ${item.op} ${quote(item.expected)}`,
      };
    }
    const ok = compareNumber(actualNum, item.op, expectedNum);
    return {
      verdict: ok ? "PASS" : "FAIL",
      evidence: `${ok ? "" : `expected ${item.op} ${item.expected} `}observed ${quote(observed)} (${element.role} [${element.index}])`,
    };
  }
  // "NAME = VALUE" is how hosts often write it: the space after "=" is not part of the value unless the field has it.
  const same = observed === item.expected || observed === item.expected?.trim();
  return {
    verdict: same ? "PASS" : "FAIL",
    evidence: `${same ? "" : `expected ${quote(item.expected)} `}observed ${quote(observed)} (${element.role} [${element.index}])`,
  };
}

export const fieldHandler: ExpectationHandler = {
  kind: "field",
  parse: (rest, raw, options) => {
    const hasNumericOp = /(?:>=|<=|!=|>|<)/.test(rest);
    if (hasNumericOp) {
      const { subject, op, expected } = parseComparison("field", rest, raw);
      if (
        op !== "=" && // The operator is inside the value, as in field:Note=a > b.
        op !== "!=" &&
        parseNormalizedNumber(expected) === null &&
        !(options?.allowParams && PARAM_PLACEHOLDER_RE.test(expected))
      ) {
        throw new ExpectationError(`field comparison ${op} expects a number, got ${quote(raw)}`);
      }
      return { kind: "field", subject, op, expected, raw };
    }
    const { subject, expected } = parseKeyValue("field", rest, raw);
    return { kind: "field", subject, op: "=", expected, raw };
  },
  evaluate: (ctx, item) => evaluateControl(ctx, item, "value"),
};

export const fieldContainsHandler: ExpectationHandler = {
  kind: "field-contains",
  parse: (rest, raw) => {
    const { subject, expected } = parseKeyValue("field-contains", rest, raw);
    if (!expected.trim()) throw new ExpectationError(`field-contains needs the text to look for, got ${quote(raw)}`);
    return { kind: "field-contains", subject, expected: expected.trim(), raw };
  },
  evaluate: (ctx, item) => {
    if (item.region && !hasObservedRegion(ctx.page, item.region)) return regionNotFound(item.region);
    const pool = scopeElementsByRegion(ctx, item.region);
    const found = pool.filter((element) => normalize(String(element.label)) === item.subject && "value" in element);
    if (found.length === 0) {
      return { verdict: "INCONCLUSIVE", reason: "not_found", evidence: `no observed field ${quote(item.subject)}` };
    }
    if (found.length > 1) {
      const where = found.map((element) => `[${element.index}] ${quote(element.value)}`).join(", ");
      return { verdict: "INCONCLUSIVE", reason: "ambiguous", evidence: `${found.length} fields: ${where}` };
    }
    const [element] = found;
    if (PASSWORD_FIELD_RE.test(`${String(element.label ?? "")} ${String(element.type ?? "")}`)) {
      return { verdict: "INCONCLUSIVE", reason: "password_field", evidence: "password field values are never read" };
    }
    const observed = String(element.value);
    const ok = normalize(observed).includes(normalize(item.expected ?? ""));
    return {
      verdict: ok ? "PASS" : "FAIL",
      evidence: `${ok ? "" : `expected to contain ${quote(item.expected)} `}observed ${quote(observed)} (${element.role} [${element.index}])`,
    };
  },
};

export const checkedHandler: ExpectationHandler = {
  kind: "checked",
  parse: (rest, raw, options) => {
    const { subject, expected: written } = parseKeyValue("checked", rest, raw);
    const expected = written.trim();
    if (expected !== "true" && expected !== "false" && !(options?.allowParams && PARAM_PLACEHOLDER_RE.test(expected))) {
      throw new ExpectationError(`checked takes true or false, got ${quote(raw)}`);
    }
    return { kind: "checked", subject, expected, raw };
  },
  evaluate: (ctx, item) => evaluateControl(ctx, item, "checked"),
};

function labelMatches(observedLabel: unknown, wanted: string): boolean {
  const norm = normalize(String(observedLabel ?? ""));
  return norm === wanted || norm.includes(wanted);
}

export const existsHandler: ExpectationHandler = {
  kind: "exists",
  parse: (rest, raw) => ({ kind: "exists", subject: normalize(rest), expected: null, raw }),
  evaluate: (ctx, item) => {
    if (item.region && !hasObservedRegion(ctx.page, item.region)) return regionNotFound(item.region);
    const pool = scopeElementsByRegion(ctx, item.region);
    const enabledHit = pool.find((el) => labelMatches(el.label, item.subject));
    if (enabledHit) {
      return {
        verdict: "PASS",
        evidence: `found ${enabledHit.role} [${enabledHit.index}] ${quote(enabledHit.label)}`,
      };
    }
    const disabledHit = ctx.disabledActions.find(
      (el) => actionMatchesRegion(el, item.region) && labelMatches(el.label, item.subject),
    );
    if (disabledHit) {
      return {
        verdict: "PASS",
        evidence: `found disabled ${disabledHit.role ?? "control"} ${quote(disabledHit.label)}`,
      };
    }
    if (ctx.whole && !omitsControls(ctx.page))
      return { verdict: "FAIL", evidence: `no control matching ${quote(item.subject)}` };
    return notVisible(`control ${quote(item.subject)}`);
  },
};

export const enabledHandler: ExpectationHandler = {
  kind: "enabled",
  parse: (rest, raw, options) => {
    const { subject, expected: written } = parseKeyValue("enabled", rest, raw);
    const expected = written.trim();
    if (expected !== "true" && expected !== "false" && !(options?.allowParams && PARAM_PLACEHOLDER_RE.test(expected))) {
      throw new ExpectationError(`enabled takes true or false, got ${quote(raw)}`);
    }
    return { kind: "enabled", subject, expected, raw };
  },
  evaluate: (ctx, item) => {
    if (item.region && !hasObservedRegion(ctx.page, item.region)) return regionNotFound(item.region);
    const pool = scopeElementsByRegion(ctx, item.region);
    const enabledMatches = pool.filter((el) => normalize(String(el.label ?? "")) === item.subject);
    const disabledMatches = ctx.disabledActions.filter(
      (el) => actionMatchesRegion(el, item.region) && normalize(String(el.label ?? "")) === item.subject,
    );
    // Also check substring match only if exact found nothing.
    const eHits = enabledMatches.length ? enabledMatches : pool.filter((el) => labelMatches(el.label, item.subject));
    const dHits = disabledMatches.length
      ? disabledMatches
      : ctx.disabledActions.filter(
          (el) => actionMatchesRegion(el, item.region) && labelMatches(el.label, item.subject),
        );
    const total = eHits.length + dHits.length;
    if (total === 0) {
      return ctx.whole && !omitsControls(ctx.page)
        ? { verdict: "INCONCLUSIVE", reason: "not_found", evidence: `no observed control ${quote(item.subject)}` }
        : notVisible(`control ${quote(item.subject)}`);
    }
    const allEnabled = dHits.length === 0;
    const allDisabled = eHits.length === 0;
    if (!allEnabled && !allDisabled) {
      return {
        verdict: "INCONCLUSIVE",
        reason: "ambiguous",
        evidence: `${eHits.length} enabled and ${dHits.length} disabled controls match ${quote(item.subject)}`,
      };
    }
    const observed = allEnabled ? "true" : "false";
    const ok = observed === item.expected;
    return {
      verdict: ok ? "PASS" : "FAIL",
      evidence: `${ok ? "" : `expected enabled=${item.expected} `}observed enabled=${observed} for ${quote(item.subject)}`,
    };
  },
};
