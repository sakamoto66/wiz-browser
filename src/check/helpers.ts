/** Shared helpers for unified predicate parsing, normalization, numeric comparison, and region scoping. */

import { ExpectationError } from "../core/errors.ts";
import { quote } from "../core/format.ts";
import type { Action, Page } from "../core/types.ts";
import { actionSpace, offscreen } from "../policies/base.ts";
import { isCssSelectorLike, KNOWN_ARIA_ROLES } from "./roles.ts";
import type { CompareOp, EvalContext, Kind, Outcome } from "./types.ts";

export { isCssSelectorLike, KNOWN_ARIA_ROLES };

export const normalize = (text: string) =>
  text
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, " ")
    .trim();

export const clip = (text: string, size = 80) => (text.length > size ? `${text.slice(0, size)}…` : text);

export const PARAM_PLACEHOLDER_RE = /^\{[a-zA-Z0-9_-]+\}$/;

function hasParamPlaceholder(value: string): boolean {
  return /\{[a-zA-Z0-9_-]+\}/.test(value);
}
void hasParamPlaceholder;

/** Parses NAME=VALUE for expectations that compare a named subject against an expected value. */
export function parseKeyValue(kind: Kind, rest: string, raw: string): { subject: string; expected: string } {
  const eq = rest.lastIndexOf("=");
  if (eq < 0) throw new ExpectationError(`Expected ${kind}:NAME=VALUE, got ${quote(raw)}`);
  const subject = normalize(rest.slice(0, eq));
  const expected = rest.slice(eq + 1);
  if (!subject) throw new ExpectationError(`Expected ${kind}:NAME=VALUE, got ${quote(raw)}`);
  return { subject, expected };
}

/** Parses `SUBJECT<op>VALUE` where `<op>` is one of `>=`, `<=`, `!=`, `=`, `>`, `<`. */
export function parseComparison(
  kind: Kind,
  rest: string,
  raw: string,
): { subject: string; op: CompareOp; expected: string } {
  const match = /^(.+?)\s*(>=|<=|!=|=|>|<)\s*(.+)$/.exec(rest.trim());
  if (!match) throw new ExpectationError(`Expected ${kind}:SUBJECT<op>VALUE, got ${quote(raw)}`);
  const subject = normalize(match[1]);
  const op = match[2] as CompareOp;
  const expected = match[3].trim();
  if (!subject || !expected) throw new ExpectationError(`Expected ${kind}:SUBJECT<op>VALUE, got ${quote(raw)}`);
  return { subject, op, expected };
}

/** Parses a bare `<op><N>` comparison such as `=0`, `<=2`, `>0`. */
export function parseBareComparison(
  kind: Kind,
  rest: string,
  raw: string,
  allowParams = false,
): { op: CompareOp; expected: string } {
  const match = /^(>=|<=|!=|=|>|<)\s*(.+)$/.exec(rest.trim());
  if (!match) throw new ExpectationError(`Expected ${kind}<op>N (e.g. ${kind}=0), got ${quote(raw)}`);
  const op = match[1] as CompareOp;
  const expected = match[2].trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(expected) && !(allowParams && PARAM_PLACEHOLDER_RE.test(expected))) {
    throw new ExpectationError(`${kind} expects a number after ${op}, got ${quote(raw)}`);
  }
  return { op, expected };
}

/** Compares two finite numbers using `<op>`. */
export function compareNumber(actual: number, op: CompareOp, expected: number): boolean {
  switch (op) {
    case "=":
      return actual === expected;
    case "!=":
      return actual !== expected;
    case ">=":
      return actual >= expected;
    case "<=":
      return actual <= expected;
    case ">":
      return actual > expected;
    case "<":
      return actual < expected;
  }
}

/** Normalizes full-width digits/signs, currency symbols, commas, and common units to a finite number. */
export function parseNormalizedNumber(raw: string): number | null {
  const halfWidth = raw
    .replace(/[\uFF10-\uFF19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\uFF0E/g, ".")
    .replace(/\uFF0C/g, ",")
    .replace(/[\uFF0B]/g, "+")
    .replace(/[\uFF0D\u2212\u2013\u2014]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
  if (!halfWidth) return null;
  const written = halfWidth
    .replace(/^[¥￥$€£+\s]+/g, (m) => (m.includes("+") ? "+" : ""))
    .replace(/\s*(?:円|件|%|％|個|点|名|人|回|枚|本|台|pt|pts|px|ms|s|usd|jpy|eur)$/i, "");
  // Commas and spaces only group digits: 12,50 and "2 3" are not one number. 1,00,000 is the Indian grouping.
  if (!/^[+-]?\s*(?:\d+|\d{1,3}(?:,\d{2,3})*,\d{3}|\d{1,3}(?: \d{3})+)(?:\.\d+)?$/.test(written)) return null;
  const num = Number(written.replace(/[,\s]/g, ""));
  return Number.isFinite(num) ? num : null;
}

/** Whether everything on the page was seen: scrolled to nothing hidden (or read whole), no cut region, no unseen frame. */
export function seenWhole(page: Page): boolean {
  const hidden = offscreen(page);
  if (!page.read && (hidden.above_px > 0 || hidden.below_px > 0)) return false;
  if (page.omitted_regions) return false;
  if (!page.read && page.regions?.some((r: Record<string, number>) => r.shown_chars < r.text_chars)) return false;
  const unseen = Object.values((page.unseen ?? {}) as Record<string, number>);
  return !unseen.some((n) => n > 0);
}

/** The snapshot keeps this much text of a region, newlines included. */
const REGION_TEXT_LIMIT = 12_000;
const isCut = (text: string) => text.length >= REGION_TEXT_LIMIT - 1;

function regionTexts(page: Page, region?: string): string[] {
  const texts = page.region_texts;
  if (!texts || typeof texts !== "object") return [];
  const needle = region?.trim().toLowerCase();
  return Object.entries(texts as Record<string, unknown>).flatMap(([key, value]) => {
    const lower = key.toLowerCase();
    const wanted = needle === undefined || lower === needle || lower.endsWith(`/${needle}`);
    return wanted && typeof value === "string" ? [value] : [];
  });
}

/** Whether none of the text, or of a region's text, was left out by a limit. Only then can words be missing from it. */
export function textSeenWhole(page: Page, region?: string): boolean {
  const texts = regionTexts(page, region);
  if (texts.some(isCut)) return false;
  if (region) return true;
  if (texts.length) {
    const known = page.region_texts as Record<string, unknown>;
    return !page.regions?.some((r: { key?: string; text_chars?: number }) => r.text_chars && !((r.key ?? "") in known));
  }
  const chars = Object.values((page.read?.chars ?? {}) as Record<string, [number, number]>);
  return !chars.some(([shown, total]) => shown < total);
}

/** Whether a limit left controls out of the observation. */
export const omitsControls = (page: Page): boolean => Boolean(page.omitted_actions || page.omitted_beyond);

/** Returns whether a named region is observed in `page.regions`, `page.region_texts`, or `page.actions`. */
export function hasObservedRegion(page: Page, region: string): boolean {
  const needle = region.trim().toLowerCase();
  if (!needle) return false;
  if (page.region_texts && typeof page.region_texts === "object") {
    for (const key of Object.keys(page.region_texts as Record<string, unknown>)) {
      if (key.toLowerCase() === needle || key.toLowerCase().endsWith(`/${needle}`)) return true;
    }
  }
  if (Array.isArray(page.regions)) {
    for (const r of page.regions as Array<{ key?: string; name?: string }>) {
      const key = String(r.key ?? r.name ?? "").toLowerCase();
      if (key === needle || key.endsWith(`/${needle}`)) return true;
    }
  }
  if (Array.isArray(page.actions)) {
    for (const a of page.actions as Action[]) {
      const reg = String(a.region ?? "").toLowerCase();
      if (reg === needle || reg.endsWith(`/${needle}`)) return true;
    }
  }
  return false;
}

/** Extracts text lines scoped to a region if specified, or the whole observed page text. */
export function scopedText(page: Page, region?: string): { text: string; foundRegion: boolean } {
  if (!region) {
    return {
      // The full-text observation leaves out tables, lists, links and controls; the region texts have every line.
      text: normalize(
        [page.text, page.read?.text, ...regionTexts(page)].filter((part) => typeof part === "string").join("\n"),
      ),
      foundRegion: true,
    };
  }
  const needle = region.trim().toLowerCase();
  if (page.region_texts && typeof page.region_texts === "object") {
    const matchedParts: string[] = [];
    for (const [key, value] of Object.entries(page.region_texts as Record<string, unknown>)) {
      const lower = key.toLowerCase();
      if (typeof value === "string" && (lower === needle || lower.endsWith(`/${needle}`))) {
        matchedParts.push(value);
      }
    }
    if (matchedParts.length) return { text: normalize(matchedParts.join("\n")), foundRegion: true };
  }
  // Fallback: parse `## <region>` sections from `page.text` / `page.read.text` if present.
  const combined = [page.text, page.read?.text].filter((part) => typeof part === "string").join("\n");
  if (combined.includes("## ")) {
    const lines = combined.split(/\r?\n/);
    const collected: string[] = [];
    let inMatch = false;
    for (const line of lines) {
      const header = /^##\s+(.+)$/.exec(line.trim());
      if (header) {
        const key = header[1].trim().toLowerCase();
        inMatch = key === needle || key.endsWith(`/${needle}`);
        continue;
      }
      if (inMatch) collected.push(line);
    }
    if (collected.length) return { text: normalize(collected.join("\n")), foundRegion: true };
  }
  return { text: "", foundRegion: false };
}

export function scopedRawLines(page: Page, region?: string): { lines: string[]; foundRegion: boolean } {
  if (!region) {
    const lines = [page.text, page.read?.text].flatMap((part) => (typeof part === "string" ? part.split(/\r?\n/) : []));
    return { lines, foundRegion: true };
  }
  const needle = region.trim().toLowerCase();
  if (page.region_texts && typeof page.region_texts === "object") {
    const lines: string[] = [];
    let found = false;
    for (const [key, value] of Object.entries(page.region_texts as Record<string, unknown>)) {
      const lower = key.toLowerCase();
      if (typeof value === "string" && (lower === needle || lower.endsWith(`/${needle}`))) {
        found = true;
        lines.push(...value.split(/\r?\n/).slice(0, isCut(value) ? -1 : undefined));
      }
    }
    if (found) return { lines, foundRegion: true };
  }
  const combined = [page.text, page.read?.text].filter((part) => typeof part === "string").join("\n");
  if (combined.includes("## ")) {
    const lines: string[] = [];
    let inMatch = false;
    let found = false;
    for (const line of combined.split(/\r?\n/)) {
      const header = /^##\s+(.+)$/.exec(line.trim());
      if (header) {
        const key = header[1].trim().toLowerCase();
        inMatch = key === needle || key.endsWith(`/${needle}`);
        if (inMatch) found = true;
        continue;
      }
      if (inMatch) lines.push(line);
    }
    if (found) return { lines, foundRegion: true };
  }
  return { lines: [], foundRegion: false };
}

export function actionMatchesRegion(action: { region?: unknown; at?: unknown }, region?: string): boolean {
  if (!region) return true;
  const needle = region.trim().toLowerCase();
  const reg = String(action.region ?? "").toLowerCase();
  const at = String(action.at ?? "").toLowerCase();
  return reg === needle || reg.endsWith(`/${needle}`) || (at.length > 0 && at.includes(needle));
}

export function scopeElementsByRegion(ctx: EvalContext, region?: string) {
  if (!region) return ctx.elements;
  // An element does not carry its region; its action does. Same-named elements are told apart by their index.
  const [, targets] = actionSpace((ctx.page.actions ?? []) as Action[]);
  return ctx.elements.filter((el) => {
    if (actionMatchesRegion(el, region)) return true;
    const target = el.options?.length ? el.options[0].index : el.index;
    const own = el.operations.map((operation: string) => targets.get(operation)?.get(target));
    return own.some((a: Action | undefined) => a && actionMatchesRegion(a, region));
  });
}

/** The lines beyond what is shown, for a value that is not in view. A line cut by the limit is left out. */
export const unshownLines = (page: Page): string[] =>
  regionTexts(page).flatMap((text) => text.split(/\r?\n/).slice(0, isCut(text) ? -1 : undefined));

export function matchingLine(page: Page, needle: string, region?: string): string {
  const lines = [
    ...scopedRawLines(page, region).lines,
    ...(region ? [] : regionTexts(page).flatMap((text) => text.split(/\r?\n/))),
  ];
  const hit = lines.map(normalize).find((line) => line.includes(needle));
  return hit ?? needle;
}

export function notVisible(what: string): Outcome {
  return {
    verdict: "INCONCLUSIVE",
    reason: "not_visible",
    evidence: `${what} not seen, and part of the page was not observed; run check again with --read`,
  };
}

export function regionNotFound(region: string): Outcome {
  return {
    verdict: "INCONCLUSIVE",
    reason: "not_found",
    evidence: `region ${quote(region)} was not observed on the page`,
  };
}

export function negateOutcome(outcome: Outcome): Outcome {
  if (outcome.verdict === "PASS") return { ...outcome, verdict: "FAIL" };
  if (outcome.verdict === "FAIL") return { ...outcome, verdict: "PASS" };
  return outcome;
}

export const PASSWORD_FIELD_RE = /password|passwd|パスワード/i;
