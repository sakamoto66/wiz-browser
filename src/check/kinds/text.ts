/** text and no-text expectations. */

import { quote } from "../../core/format.ts";
import { clip, haystack, matchingLine, normalize, notVisible } from "../helpers.ts";
import type { ExpectationHandler } from "../types.ts";

export const textHandler: ExpectationHandler = {
  kind: "text",
  parse: (rest, raw) => ({ kind: "text", subject: normalize(rest), expected: null, raw }),
  evaluate: ({ page, whole, elements }, item) => {
    if (haystack(page).includes(item.subject)) {
      return { verdict: "PASS", evidence: quote(clip(matchingLine(page, item.subject))) };
    }
    const fieldMatch = elements.find(
      (el) => typeof el.value === "string" && normalize(el.value).includes(item.subject),
    );
    const fieldHint = fieldMatch
      ? ` (matched value of field ${quote(String(fieldMatch.label))}; use field:${String(fieldMatch.label)}=... for form inputs)`
      : "";
    if (whole) return { verdict: "FAIL", evidence: `not on the page${fieldHint}` };
    const base = notVisible(quote(item.subject));
    return fieldHint ? { ...base, evidence: `${base.evidence}${fieldHint}` } : base;
  },
};

export const noTextHandler: ExpectationHandler = {
  kind: "no-text",
  parse: (rest, raw) => ({ kind: "no-text", subject: normalize(rest), expected: null, raw }),
  evaluate: ({ page, whole }, item) => {
    if (haystack(page).includes(item.subject)) {
      return { verdict: "FAIL", evidence: `found: ${quote(clip(matchingLine(page, item.subject)))}` };
    }
    return whole ? { verdict: "PASS", evidence: "not on the page" } : notVisible(quote(item.subject));
  },
};
