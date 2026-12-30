/**
 * url, url-contains, title, and title-contains expectations.
 * Spaces around the expected text are dropped: hosts write "url: /path", and neither an
 * address nor a document title begins or ends with one.
 */

import { quote } from "../../core/format.ts";
import type { ExpectationHandler } from "../types.ts";

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

export const urlHandler: ExpectationHandler = {
  kind: "url",
  parse: (rest, raw) => ({ kind: "url", subject: rest.trim(), expected: null, raw }),
  evaluate: ({ page }, item) => {
    const target = item.subject.startsWith("/") ? pathOf(String(page.url)) : String(page.url);
    const same = target === item.subject;
    return {
      verdict: same ? "PASS" : "FAIL",
      evidence: `${same ? "" : `expected ${quote(item.subject)} `}observed ${quote(target)}`,
    };
  },
};

export const urlContainsHandler: ExpectationHandler = {
  kind: "url-contains",
  parse: (rest, raw) => ({ kind: "url-contains", subject: rest.trim(), expected: null, raw }),
  evaluate: ({ page }, item) => {
    const observed = String(page.url ?? "");
    const ok = observed.includes(item.subject);
    return {
      verdict: ok ? "PASS" : "FAIL",
      evidence: `${ok ? "" : `expected URL containing ${quote(item.subject)} `}observed ${quote(observed)}`,
    };
  },
};

export const titleHandler: ExpectationHandler = {
  kind: "title",
  parse: (rest, raw) => ({ kind: "title", subject: rest.trim(), expected: null, raw }),
  evaluate: ({ page }, item) => {
    const observed = String(page.title);
    const same = observed === item.subject;
    return {
      verdict: same ? "PASS" : "FAIL",
      evidence: `${same ? "" : `expected ${quote(item.subject)} `}observed ${quote(observed)}`,
    };
  },
};

export const titleContainsHandler: ExpectationHandler = {
  kind: "title-contains",
  parse: (rest, raw) => ({ kind: "title-contains", subject: rest.trim(), expected: null, raw }),
  evaluate: ({ page }, item) => {
    const observed = String(page.title ?? "");
    const ok = observed.includes(item.subject);
    return {
      verdict: ok ? "PASS" : "FAIL",
      evidence: `${ok ? "" : `expected title containing ${quote(item.subject)} `}observed ${quote(observed)}`,
    };
  },
};
