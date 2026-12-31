/**
 * url, url-contains, title, and title-contains expectations.
 * Spaces around the expected text are dropped: hosts write "url: /path", and neither an
 * address nor a document title begins or ends with one.
 */

import { quote } from "../../core/format.ts";
import type { ExpectationHandler } from "../types.ts";

/** The path, with the query and the fragment when the expected address gives them. */
function pathOf(url: string, expected: string): string {
  try {
    const { pathname, search, hash } = new URL(url);
    return pathname + (expected.includes("?") ? search : "") + (expected.includes("#") ? hash : "");
  } catch {
    return url;
  }
}

/** An address is observed percent-encoded, but expected as people write it, such as /検索. */
function decoded(url: string): string {
  try {
    return decodeURI(url);
  } catch {
    return url;
  }
}

export const urlHandler: ExpectationHandler = {
  kind: "url",
  parse: (rest, raw) => ({ kind: "url", subject: rest.trim(), expected: null, raw }),
  evaluate: ({ page }, item) => {
    const target = item.subject.startsWith("/") ? pathOf(String(page.url), item.subject) : String(page.url);
    const same = target === item.subject || decoded(target) === decoded(item.subject);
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
    const ok = observed.includes(item.subject) || decoded(observed).includes(decoded(item.subject));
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
