/** HTTP transport, retry, and strict choice-probability validation for the Jev (TypeSafe) API. */

import { sleepAbortable, toJson } from "../core/format.ts";
import { type NormalizedBox, PolicyError } from "../core/types.ts";

const URL = "https://api.typesafe.ai/v1/systemone";
const TIMEOUT_MS = 25_000;
/** The start of Jev's error body, for the run log. */
const ERROR_CHARS = 500;
const IMAGES_HEADER = "TypeSafe-Danger-Zone-Images";

/** The subset of fetch that JevPolicy uses, so tests can answer without a network. */
export type Fetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    rawBody?: Uint8Array;
    signal: AbortSignal;
  },
) => Promise<{ status: number; json(): Promise<unknown> }>;

export interface BinaryPart {
  name: string;
  filename: string;
  mime: string;
  data: Buffer;
}

// biome-ignore lint/suspicious/noExplicitAny: Jev's response is validated field by field.
export type Json = any;

async function errorBody(response: Awaited<ReturnType<Fetch>>): Promise<string | null> {
  try {
    const body = await response.json();
    return (typeof body === "string" ? body : JSON.stringify(body)).slice(0, ERROR_CHARS);
  } catch {
    return null;
  }
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new PolicyError("Jev request aborted by shutdown.");
}

export async function postJson(fetchJson: Fetch, key: string, body: unknown, signal?: AbortSignal): Promise<Json> {
  const request = toJson(body);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
  };
  return sendWithRetry(fetchJson, headers, request, request.length, undefined, signal);
}

/** Sends a System One request with image binary parts over RFC-7578 multipart/form-data (`TypeSafe-Danger-Zone-Images: true`). */
export async function postMultipart(
  fetchJson: Fetch,
  key: string,
  body: unknown,
  parts: BinaryPart[],
  signal?: AbortSignal,
): Promise<Json> {
  const request = toJson(body);
  const boundary = `----wiz-browser${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const chunks: Buffer[] = [
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="request"\r\nContent-Type: application/json\r\n\r\n${request}\r\n`,
    ),
  ];
  for (const part of parts) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\nContent-Type: ${part.mime}\r\n\r\n`,
      ),
      part.data,
      Buffer.from("\r\n"),
    );
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  const rawBody = new Uint8Array(Buffer.concat(chunks));
  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    "Content-Type": `multipart/form-data; boundary=${boundary}`,
    [IMAGES_HEADER]: "true",
  };
  return sendWithRetry(fetchJson, headers, request, request.length, rawBody, signal);
}

/**
 * Why the connection failed, for the run log only: the error's name and, when fetch gives one, its system code
 * (such as ETIMEDOUT or ECONNRESET). The message and the URL are left out.
 */
function connectionReason(error: unknown): string {
  const name = error instanceof Error ? error.name : "unknown";
  const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
  const code = typeof cause?.code === "string" && /^[A-Z_]+$/.test(cause.code) ? cause.code : null;
  return code ? `${name}:${code}` : name;
}

async function sendWithRetry(
  fetchJson: Fetch,
  headers: Record<string, string>,
  body: string,
  requestChars: number,
  rawBody?: Uint8Array,
  externalSignal?: AbortSignal,
): Promise<Json> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (externalSignal?.aborted) throw abortError(externalSignal);
    let response: Awaited<ReturnType<Fetch>>;
    const signal = externalSignal
      ? AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), externalSignal])
      : AbortSignal.timeout(TIMEOUT_MS);
    try {
      response = await fetchJson(URL, {
        method: "POST",
        headers,
        body,
        ...(rawBody ? { rawBody } : {}),
        signal,
      });
    } catch (error) {
      if (externalSignal?.aborted) throw abortError(externalSignal);
      // A decision changes nothing, so one that never arrived is asked for once more.
      if (attempt === 0 && (error as Error | undefined)?.name === "TimeoutError") continue;
      throw new PolicyError("Jev connection failed; no action executed.", { connection: connectionReason(error) });
    }
    if (externalSignal?.aborted) throw abortError(externalSignal);
    if ([429, 503, 529].includes(response.status) && attempt < 2) {
      await sleepAbortable(500 * 2 ** attempt, externalSignal);
      if (externalSignal?.aborted) throw abortError(externalSignal);
      continue;
    }
    if (response.status >= 400) {
      throw new PolicyError(`Jev returned HTTP ${response.status}; no action executed.`, {
        http_status: response.status,
        request_chars: requestChars,
        error: await errorBody(response),
      });
    }
    try {
      return await response.json();
    } catch {
      if (externalSignal?.aborted) throw abortError(externalSignal);
      throw new PolicyError("Invalid Jev response; no action executed.");
    }
  }
  throw new PolicyError("Jev unavailable; no action executed.");
}

const isProbability = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;

/** The choice is one of the offered ids, every id has a probability, they add up to 1, and none beats the choice. */
function isValidChoice(answer: Json, keys: Set<string>): boolean {
  const probabilities = answer?.probabilities;
  if (!probabilities || typeof probabilities !== "object" || Array.isArray(probabilities)) return false;
  if (typeof answer.choice !== "string" || !keys.has(answer.choice)) return false;
  const given = Object.keys(probabilities);
  if (given.length !== keys.size || !given.every((k) => keys.has(k))) return false;
  const values = Object.values(probabilities);
  if (!values.every(isProbability) || !isProbability(answer.confidence)) return false;
  if (Math.abs(values.reduce((a, b) => a + b, 0) - 1) >= 0.02) return false;
  return probabilities[answer.choice] >= Math.max(...values) - 1e-6;
}

export function validateChoice(answer: Json, ids: Iterable<string>): Json {
  if (!isValidChoice(answer, new Set(ids))) throw new PolicyError("Invalid Jev response; no action executed.");
  return answer;
}

export function validateNoul(answer: Json): number {
  const n = answer && typeof answer === "object" && !Array.isArray(answer) ? answer.noul : null;
  if (!isProbability(n)) throw new PolicyError("Invalid Jev noul response; no action executed.");
  return n;
}

/**
 * Validates a Jev `score` answer in `[0, maxScore]`.
 * Validates `confidence` in `[0, 1]` ONLY if present, else falls back to max of valid `probabilities`,
 * else `score / maxScore`. Throws `PolicyError` on malformed output.
 */
export function validateScore(answer: Json, maxScore: number): { score: number; confidence: number } {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) {
    throw new PolicyError("Invalid Jev score response; no action executed.");
  }
  const score = answer.score;
  if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > maxScore) {
    throw new PolicyError("Invalid Jev score response; no action executed.");
  }
  let confidence: number;
  if (answer.confidence !== undefined) {
    if (!isProbability(answer.confidence)) {
      throw new PolicyError("Invalid Jev score response; no action executed.");
    }
    confidence = answer.confidence;
  } else if (answer.probabilities !== undefined) {
    const probs = answer.probabilities;
    if (!probs || typeof probs !== "object" || Array.isArray(probs)) {
      throw new PolicyError("Invalid Jev score response; no action executed.");
    }
    const vals = Object.values(probs);
    if (!vals.length || !vals.every(isProbability)) {
      throw new PolicyError("Invalid Jev score response; no action executed.");
    }
    confidence = Math.max(...vals);
  } else {
    confidence = maxScore > 0 ? score / maxScore : 0;
  }
  return { score, confidence };
}

/** Validates a Jev Vision `box` answer: 0..1 normalized bounds with top < bottom, left < right, and confidence. */
export function validateBox(answer: Json): { box: NormalizedBox; confidence: number } {
  const b = answer && typeof answer === "object" && !Array.isArray(answer) ? answer.box : null;
  if (!b || typeof b !== "object" || Array.isArray(b)) {
    throw new PolicyError("Invalid Jev box response; no action executed.");
  }
  const { top, bottom, left, right } = b;
  const validBounds =
    [top, bottom, left, right].every(isProbability) &&
    (top as number) < (bottom as number) &&
    (left as number) < (right as number);
  const confidence = answer.confidence;
  if (!validBounds || !isProbability(confidence)) {
    throw new PolicyError("Invalid Jev box bounds; no action executed.");
  }
  return {
    box: { top: top as number, bottom: bottom as number, left: left as number, right: right as number },
    confidence,
  };
}
