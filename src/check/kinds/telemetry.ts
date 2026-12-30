/** Telemetry and download expectations: console-errors, network-errors, network-errors-all, network, downloaded. */

import type { NetworkEntry } from "../../browser/telemetry.ts";
import { ExpectationError } from "../../core/errors.ts";
import { quote } from "../../core/format.ts";
import { compareNumber, PARAM_PLACEHOLDER_RE, parseBareComparison, parseKeyValue } from "../helpers.ts";
import type { EvalContext, Expectation, ExpectationHandler, Outcome } from "../types.ts";

function originOf(url: string): string | null {
  try {
    return new URL(url).origin.toLowerCase();
  } catch {
    return null;
  }
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

function isFavicon404(entry: NetworkEntry): boolean {
  if (entry.status !== 404) return false;
  try {
    return new URL(entry.url).pathname === "/favicon.ico";
  } catch {
    return entry.url.endsWith("/favicon.ico");
  }
}

function inNetworkScope(entry: NetworkEntry, pageUrl: string, allowedDomains?: string[] | null): boolean {
  if (isFavicon404(entry)) return false;
  const pageOrigin = originOf(pageUrl);
  const entryOrigin = originOf(entry.url);
  if (pageOrigin && entryOrigin && pageOrigin === entryOrigin) return true;
  if (allowedDomains?.length) {
    const h = hostOf(entry.url);
    if (h) {
      const hostname = h.split(":")[0];
      if (
        allowedDomains.some((d) => {
          const clean = d.toLowerCase().trim();
          return clean === h || clean === hostname || hostname.endsWith(`.${clean}`);
        })
      ) {
        return true;
      }
    }
  }
  return !pageOrigin;
}

function isNetworkError(entry: NetworkEntry): boolean {
  return entry.status === null || entry.status >= 400;
}

function filterBySince<T extends { ts: number }>(entries: T[], sinceTs?: number): T[] {
  return sinceTs !== undefined ? entries.filter((e) => e.ts >= sinceTs) : entries;
}

function unsupported(what: string): Outcome {
  return {
    verdict: "INCONCLUSIVE",
    reason: "unsupported",
    evidence: `${what} telemetry is not supported on this browser engine`,
  };
}

export const consoleErrorsHandler: ExpectationHandler = {
  kind: "console-errors",
  parse: (rest, raw, options) => {
    const { op, expected } = parseBareComparison("console-errors", rest, raw, options?.allowParams);
    return { kind: "console-errors", subject: "", op, expected, raw };
  },
  evaluate: (ctx: EvalContext, item: Expectation): Outcome => {
    const entries = ctx.telemetry?.console;
    if (entries === undefined || entries === null) return unsupported("console");
    const errors = filterBySince(entries, ctx.telemetry?.sinceTs).filter(
      (e) => e.level === "error" || e.level === "pageerror",
    );
    const op = item.op ?? "=";
    const target = Number(item.expected);
    const ok = compareNumber(errors.length, op, target);
    const detail = errors.length
      ? `: ${errors
          .slice(0, 2)
          .map((e) => e.text)
          .join(" | ")}`
      : "";
    return {
      verdict: ok ? "PASS" : "FAIL",
      evidence: `${ok ? "" : `expected ${op} ${target} `}observed ${errors.length} console error(s)${detail}`,
    };
  },
};

function evaluateNetworkErrors(ctx: EvalContext, item: Expectation, includeAll: boolean): Outcome {
  const entries = ctx.telemetry?.network;
  if (entries === undefined || entries === null) return unsupported("network");
  const scoped = filterBySince(entries, ctx.telemetry?.sinceTs).filter((e) =>
    includeAll ? true : inNetworkScope(e, String(ctx.page.url ?? ""), ctx.telemetry?.allowedDomains),
  );
  const errors = scoped.filter(isNetworkError);
  const op = item.op ?? "=";
  const target = Number(item.expected);
  const ok = compareNumber(errors.length, op, target);
  const detail = errors.length
    ? `: ${errors
        .slice(0, 2)
        .map((e) => `${e.status ?? e.error ?? "fail"} ${e.url}`)
        .join(" | ")}`
    : "";
  return {
    verdict: ok ? "PASS" : "FAIL",
    evidence: `${ok ? "" : `expected ${op} ${target} `}observed ${errors.length} network error(s)${detail}`,
  };
}

export const networkErrorsHandler: ExpectationHandler = {
  kind: "network-errors",
  parse: (rest, raw, options) => {
    const { op, expected } = parseBareComparison("network-errors", rest, raw, options?.allowParams);
    return { kind: "network-errors", subject: "", op, expected, raw };
  },
  evaluate: (ctx, item) => evaluateNetworkErrors(ctx, item, false),
};

export const networkErrorsAllHandler: ExpectationHandler = {
  kind: "network-errors-all",
  parse: (rest, raw, options) => {
    const { op, expected } = parseBareComparison("network-errors-all", rest, raw, options?.allowParams);
    return { kind: "network-errors-all", subject: "", op, expected, raw };
  },
  evaluate: (ctx, item) => evaluateNetworkErrors(ctx, item, true),
};

function matchesStatusSpec(status: number | null, spec: string): boolean {
  if (status === null) return spec.toLowerCase() === "failed" || spec.toLowerCase() === "error";
  const classMatch = /^([1-5])xx$/i.exec(spec);
  if (classMatch) {
    const base = Number(classMatch[1]) * 100;
    return status >= base && status < base + 100;
  }
  return String(status) === spec;
}

export const networkHandler: ExpectationHandler = {
  kind: "network",
  parse: (rest, raw, options) => {
    const { subject, expected } = parseKeyValue("network", rest, raw);
    const status = expected.trim();
    if (
      !/^(?:\d{3}|[1-5]xx|failed|error)$/i.test(status) &&
      !(options?.allowParams && PARAM_PLACEHOLDER_RE.test(status))
    ) {
      throw new ExpectationError(`network expects status code or class (e.g. 200, 2xx), got ${quote(raw)}`);
    }
    return { kind: "network", subject, expected: status, raw };
  },
  evaluate: (ctx, item) => {
    const entries = ctx.telemetry?.network;
    if (entries === undefined || entries === null) return unsupported("network");
    const needle = item.subject.toLowerCase();
    const matches = filterBySince(entries, ctx.telemetry?.sinceTs).filter((e) => e.url.toLowerCase().includes(needle));
    if (!matches.length) {
      return {
        verdict: "FAIL",
        evidence: `no network request matching ${quote(item.subject)} in scope`,
      };
    }
    const latest = matches[matches.length - 1];
    const ok = matchesStatusSpec(latest.status, item.expected ?? "");
    const shown = latest.status !== null ? String(latest.status) : (latest.error ?? "failed");
    return {
      verdict: ok ? "PASS" : "FAIL",
      evidence: `${ok ? "" : `expected ${item.expected} `}observed ${shown} on ${latest.method} ${latest.url}`,
    };
  },
};

export const downloadedHandler: ExpectationHandler = {
  kind: "downloaded",
  parse: (rest, raw) => ({ kind: "downloaded", subject: rest.trim(), expected: null, raw }),
  evaluate: (ctx, item) => {
    if (ctx.telemetry?.downloadDirSet === false) {
      return {
        verdict: "INCONCLUSIVE",
        reason: "download_dir_unset",
        evidence: "download_dir is not set for this session",
      };
    }
    const downloads = ctx.telemetry?.downloads ?? [];
    const needle = item.subject.toLowerCase();
    const hit = downloads.find((d) => !d.error && d.name.toLowerCase().includes(needle));
    if (hit) {
      return { verdict: "PASS", evidence: `downloaded ${quote(hit.name)} (${hit.bytes} bytes)` };
    }
    const errHit = downloads.find((d) => d.error && d.name.toLowerCase().includes(needle));
    return {
      verdict: "FAIL",
      evidence: errHit
        ? `download failed for ${quote(errHit.name)}: ${errHit.error}`
        : `no completed download matching ${quote(item.subject)}`,
    };
  },
};
