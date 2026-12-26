/** Token-budget and per-question choice-limit fitting for Jev requests. */

import { toJson } from "../core/format.ts";
import type { PerceptionRequest } from "../core/types.ts";

// Jev refuses a request over its token limit (HTTP 400 max_tokens_exceeded) and a question with more than 255
// choices (HTTP 422).
export const TOKEN_BUDGET = 24_000;
const MAX_CHOICES = 255;
export const OVER_LIMIT = "max_tokens_exceeded";
export const FIT_TRIES = 3;
export const SHRINK = 0.6;

/** A rough token count: about 3 characters a token for ASCII, 1.5 tokens for each other character (such as CJK). */
export function estimateTokens(text: string): number {
  let ascii = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) ascii++;
  return Math.ceil(ascii / 3 + (text.length - ascii) * 1.5);
}

function criteriaSize(question: unknown): number {
  const criteria = (question as { criteria?: Map<string, unknown> | Record<string, unknown> | readonly unknown[] })
    .criteria;
  if (!criteria) return 0;
  if (criteria instanceof Map) return criteria.size;
  if (Array.isArray(criteria)) return criteria.length;
  return Object.keys(criteria).length;
}

/** The number of choices over all questions of a request. */
function choiceCount(questions: Record<string, unknown>): number {
  let total = 0;
  for (const question of Object.values(questions)) total += criteriaSize(question);
  return total;
}

// The serialized form of each request body, kept while the body is alive: fitting, the run log and the refusal
// estimate read the same body, and serializing a large one is the costly part.
const serialized = new WeakMap<object, string>();

/** The body as sent: toJson, computed once per body object. */
export function requestJson(body: unknown): string {
  if (typeof body !== "object" || body === null) return toJson(body);
  let json = serialized.get(body);
  if (json === undefined) {
    json = toJson(body);
    serialized.set(body, json);
  }
  return json;
}

/** What a request holds, as counts: for the run log, so a refusal can be set beside the requests that went through. */
export function requestSize(fitted: {
  body: unknown;
  questions: Record<string, unknown>;
  targets?: Map<string, Map<string, unknown>>;
  candidateKeys?: string[];
}) {
  const chars = requestJson(fitted.body);
  const elements = fitted.targets
    ? [...fitted.targets.values()].reduce((n, m) => n + m.size, 0)
    : (fitted.candidateKeys?.length ?? 0);
  return {
    estimated_tokens: estimateTokens(chars),
    request_chars: chars.length,
    choices: choiceCount(fitted.questions),
    elements,
  };
}

function fits(body: unknown, questions: Record<string, unknown>, budget: number): boolean {
  for (const question of Object.values(questions)) {
    if (criteriaSize(question) > MAX_CHOICES) return false;
  }
  return estimateTokens(requestJson(body)) <= budget;
}

function fitsPerception(body: unknown, questions: Record<string, unknown>, budget: number): boolean {
  if (choiceCount(questions) > MAX_CHOICES) return false;
  return fits(body, questions, budget);
}

function truncatePageText(page: Record<string, unknown>, nextLimit: number): Record<string, unknown> {
  const updated: Record<string, unknown> = { ...page };
  if (typeof updated.text === "string" && updated.text.length > nextLimit) {
    updated.text = updated.text.slice(0, nextLimit);
  }
  if (updated.read && typeof updated.read === "object") {
    const read = updated.read as { text?: unknown; chars?: unknown };
    if (typeof read.text === "string" && read.text.length > nextLimit) {
      updated.read = { ...read, text: read.text.slice(0, nextLimit) };
    }
  }
  if (updated.offscreen_tables && typeof updated.offscreen_tables === "object") {
    const tables = updated.offscreen_tables as { text?: unknown; chars?: unknown };
    if (typeof tables.text === "string" && tables.text.length > nextLimit) {
      updated.offscreen_tables = { ...tables, text: tables.text.slice(0, nextLimit) };
    }
  }
  return updated;
}

function maxPageTextLength(page: Record<string, unknown>): number {
  let maxLen = typeof page.text === "string" ? page.text.length : 0;
  if (page.read && typeof page.read === "object") {
    const t = (page.read as { text?: unknown }).text;
    if (typeof t === "string" && t.length > maxLen) maxLen = t.length;
  }
  if (page.offscreen_tables && typeof page.offscreen_tables === "object") {
    const t = (page.offscreen_tables as { text?: unknown }).text;
    if (typeof t === "string" && t.length > maxLen) maxLen = t.length;
  }
  return maxLen;
}

/**
 * Fits a Layer 2 `PerceptionRequest` within `TOKEN_BUDGET` and the `MAX_CHOICES` (`<= 255`) criteria limit
 * by trimming lowest-priority candidates from the tail and truncating `page.text` without mutating `req`.
 */
export function fitPerception<T extends { body: unknown; questions: Record<string, unknown>; candidateKeys: string[] }>(
  req: PerceptionRequest,
  build: (req: PerceptionRequest) => T,
  budget = TOKEN_BUDGET,
): T & { request: PerceptionRequest; dropped: number } {
  let current: PerceptionRequest = {
    ...req,
    values: req.values.slice(0, MAX_CHOICES - 1),
    ...(req.files ? { files: req.files.slice(0, MAX_CHOICES - 1) } : {}),
  };
  let built = build(current);
  if (fitsPerception(built.body, built.questions, budget)) {
    return { ...built, request: current, dropped: req.candidates.length - current.candidates.length };
  }

  // First enforce total criteria <= MAX_CHOICES by trimming tail candidates (or values/files if no candidates).
  while (choiceCount(built.questions) > MAX_CHOICES) {
    if (current.candidates.length > 0) {
      const drop = Math.max(1, Math.ceil((choiceCount(built.questions) - MAX_CHOICES) / 6));
      current = { ...current, candidates: current.candidates.slice(0, Math.max(0, current.candidates.length - drop)) };
      built = build(current);
    } else if (current.values.length > 0 || (current.files?.length ?? 0) > 0) {
      current = {
        ...current,
        values: current.values.slice(0, Math.max(0, current.values.length - 10)),
        ...(current.files ? { files: current.files.slice(0, Math.max(0, current.files.length - 10)) } : {}),
      };
      built = build(current);
    } else {
      break;
    }
  }

  // Next enforce token budget: truncate long page text first, then trim tail candidates, then clear text/history.
  while (estimateTokens(requestJson(built.body)) > budget) {
    const textLen = maxPageTextLength(current.page);
    if (textLen > 2000) {
      const nextLimit = Math.max(1500, Math.floor(textLen * 0.5));
      current = { ...current, page: truncatePageText(current.page, nextLimit) };
      built = build(current);
      continue;
    }
    if (current.candidates.length > 0) {
      const step = Math.max(1, Math.ceil(current.candidates.length / 8));
      current = { ...current, candidates: current.candidates.slice(0, Math.max(0, current.candidates.length - step)) };
      built = build(current);
      continue;
    }
    if (textLen > 0 || current.history.length > 2) {
      current = {
        ...current,
        page: truncatePageText(current.page, 0),
        history: current.history.slice(-2),
      };
      built = build(current);
      continue;
    }
    break;
  }

  return {
    ...built,
    request: current,
    dropped: req.candidates.length - current.candidates.length,
  };
}
