/** text and no-text expectations (with optional `in:<region>|` scoping). */

import { quote } from "../../core/format.ts";
import { clip, matchingLine, normalize, notVisible, regionNotFound, scopedText, textSeenWhole } from "../helpers.ts";
import type { ExpectationHandler } from "../types.ts";

export const textHandler: ExpectationHandler = {
  kind: "text",
  parse: (rest, raw) => ({ kind: "text", subject: normalize(rest), expected: null, raw }),
  evaluate: ({ page, whole, elements }, item) => {
    const { text, foundRegion } = scopedText(page, item.region);
    if (item.region && !foundRegion) return regionNotFound(item.region);
    if (text.includes(item.subject)) {
      return { verdict: "PASS", evidence: quote(clip(matchingLine(page, item.subject, item.region))) };
    }
    const fieldMatch = elements.find(
      (el) => typeof el.value === "string" && normalize(el.value).includes(item.subject),
    );
    const fieldHint = fieldMatch
      ? ` (matched value of field ${quote(String(fieldMatch.label))}; use field:${String(fieldMatch.label)}=... for form inputs)`
      : "";
    if ((whole || item.region) && textSeenWhole(page, item.region))
      return { verdict: "FAIL", evidence: `not on the page${fieldHint}` };
    const base = notVisible(quote(item.subject));
    return fieldHint ? { ...base, evidence: `${base.evidence}${fieldHint}` } : base;
  },
};

export const noTextHandler: ExpectationHandler = {
  kind: "no-text",
  parse: (rest, raw) => ({ kind: "no-text", subject: normalize(rest), expected: null, raw }),
  evaluate: ({ page, whole }, item) => {
    const { text, foundRegion } = scopedText(page, item.region);
    if (item.region && !foundRegion) return regionNotFound(item.region);
    if (text.includes(item.subject)) {
      return { verdict: "FAIL", evidence: `found: ${quote(clip(matchingLine(page, item.subject, item.region)))}` };
    }
    return (whole || item.region) && textSeenWhole(page, item.region)
      ? { verdict: "PASS", evidence: "not on the page" }
      : notVisible(quote(item.subject));
  },
};
