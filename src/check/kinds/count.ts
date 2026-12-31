/** count expectation: number of observed elements with a given ARIA role, with comparison operators. */

import { ExpectationError } from "../../core/errors.ts";
import { quote } from "../../core/format.ts";
import {
  compareNumber,
  hasObservedRegion,
  isCssSelectorLike,
  KNOWN_ARIA_ROLES,
  notVisible,
  omitsControls,
  PARAM_PLACEHOLDER_RE,
  parseComparison,
  regionNotFound,
  scopeElementsByRegion,
} from "../helpers.ts";
import type { ExpectationHandler } from "../types.ts";

export const countHandler: ExpectationHandler = {
  kind: "count",
  parse: (rest, raw, options) => {
    const { subject, op, expected } = parseComparison("count", rest, raw);
    const role = subject.toLowerCase();
    if (isCssSelectorLike(role) || !KNOWN_ARIA_ROLES.has(role)) {
      throw new ExpectationError(`count requires a known ARIA role (not a CSS selector), got ${quote(raw)}`);
    }
    if (!/^\d+$/.test(expected) && !(options?.allowParams && PARAM_PLACEHOLDER_RE.test(expected))) {
      throw new ExpectationError(`count takes a whole number, got ${quote(raw)}`);
    }
    return { kind: "count", subject: role, op, expected, raw };
  },
  evaluate: (ctx, item) => {
    if (item.region && !hasObservedRegion(ctx.page, item.region)) return regionNotFound(item.region);
    const pool = scopeElementsByRegion(ctx, item.region);
    const count = pool.filter((element) => String(element.role ?? "").toLowerCase() === item.subject).length;
    if (!ctx.whole && !item.region) return notVisible(`all ${quote(item.subject)} elements`);
    const target = Number(item.expected);
    const op = item.op ?? "=";
    const same = compareNumber(count, op, target);
    // With controls left out there are at least this many, which settles only some comparisons.
    if (omitsControls(ctx.page) && !(count > target || (op === ">=" && same))) {
      return notVisible(`all ${quote(item.subject)} elements`);
    }
    return {
      verdict: same ? "PASS" : "FAIL",
      evidence: `${same ? "" : `expected ${op} ${item.expected} `}observed ${count}`,
    };
  },
};
