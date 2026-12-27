/** The helper's HTTP exchange with an OpenAI-compatible endpoint, and how a JSON reply is read. */

import { sleepAbortable } from "../core/format.ts";
import { PolicyError } from "../core/types.ts";

export type HelperFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  },
) => Promise<{ status: number; json(): Promise<unknown> }>;

const TIMEOUT_MS = 30_000;

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new PolicyError("Helper request aborted by shutdown.");
}

/** One POST, tried again while the endpoint says it is busy. */
export async function postWithRetry(
  fetchJson: HelperFetch,
  url: string,
  apiKey: string,
  body: string,
  outer?: AbortSignal,
  timeoutMs = TIMEOUT_MS,
): Promise<unknown> {
  const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
  for (let attempt = 0; attempt < 3; attempt++) {
    if (outer?.aborted) throw abortError(outer);
    const signal = outer ? AbortSignal.any([AbortSignal.timeout(timeoutMs), outer]) : AbortSignal.timeout(timeoutMs);
    let response: Awaited<ReturnType<HelperFetch>>;
    try {
      response = await fetchJson(url, { method: "POST", headers, body, signal });
    } catch {
      if (outer?.aborted) throw abortError(outer);
      throw new PolicyError("Helper connection failed.");
    }
    if (outer?.aborted) throw abortError(outer);
    if ([429, 503, 529].includes(response.status) && attempt < 2) {
      await sleepAbortable(500 * 2 ** attempt, outer);
      if (outer?.aborted) throw abortError(outer);
      continue;
    }
    if (response.status >= 400) {
      throw new PolicyError(`Helper returned HTTP ${response.status}.`, { http_status: response.status });
    }
    try {
      return await response.json();
    } catch {
      if (outer?.aborted) throw abortError(outer);
      throw new PolicyError("Invalid Helper response payload.");
    }
  }
  throw new PolicyError("Helper unavailable.");
}

/**
 * The first object of a reply. A model that reasons was seen to send several JSON objects in one reply, some with
 * stray words between them, although JSON mode was asked for.
 */
export function firstObject(content: string): string {
  const reply = content.trim();
  if (!reply.startsWith("{")) return reply;
  let depth = 0;
  let inString = false;
  for (let i = 0; i < reply.length; i++) {
    const ch = reply[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return reply.slice(0, i + 1);
  }
  return reply;
}

/** `text` as a JSON object, or null. */
export function jsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(firstObject(text));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
