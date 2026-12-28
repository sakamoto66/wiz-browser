/**
 * Shared OpenAI Responses API client for opt-in auxiliary LLM helpers (text and optional multimodal `input_image`).
 * Default OFF: active only when `WIZ_BROWSER_AUX_LLM=1` and `OPENAI_API_KEY` are set in the environment.
 * Multimodal `input_image` additionally requires `WIZ_BROWSER_AUX_VISION=1`.
 */

import type { Recorder } from "../core/metrics.ts";

const RESPONSES_URL = "https://api.openai.com/v1/responses";
const DEFAULT_MODEL = "gpt-6-luna";
const VALID_EFFORTS = new Set(["low", "medium", "high"]);
const DEFAULT_AUX_TIMEOUT_MS = 45_000;

interface ResponsesUsage {
  input_tokens?: number;
  output_tokens?: number;
  output_tokens_details?: { reasoning_tokens?: number };
}

interface ResponsesOutputItem {
  type?: string;
  content?: Array<{ type?: string; text?: string }>;
}

interface ResponsesBody {
  output_text?: string;
  output?: ResponsesOutputItem[];
  usage?: ResponsesUsage;
  error?: { message?: string };
}

export interface AuxOptions {
  signal?: AbortSignal;
  /** Per-call HTTP timeout in ms (defaults to 45s so hung sockets never freeze a run for 5+ min). */
  timeoutMs?: number;
  /** Test seam: explicit fetch implementation required when running under VITEST. */
  fetchFn?: typeof fetch;
}

export type AuxPurpose =
  "aux_extract" | "aux_value" | "aux_replan" | "aux_drilldown_plan" | "aux_drilldown_resolve" | "aux_visual_read";

/** True only when the user explicitly opts in via env var and provides OPENAI_API_KEY in the environment. */
export function isAuxEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = (env.WIZ_BROWSER_AUX_LLM ?? "").trim().toLowerCase();
  if (flag !== "1" && flag !== "true") return false;
  return Boolean(env.OPENAI_API_KEY?.trim());
}

/** True only when both `WIZ_BROWSER_AUX_LLM=1` and `WIZ_BROWSER_AUX_VISION=1` are set. */
export function isAuxVisionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isAuxEnabled(env)) return false;
  const flag = (env.WIZ_BROWSER_AUX_VISION ?? "").trim().toLowerCase();
  return flag === "1" || flag === "true";
}

function readAuxConfig(env: NodeJS.ProcessEnv = process.env) {
  const model = env.WIZ_BROWSER_AUX_MODEL?.trim() || DEFAULT_MODEL;
  const rawEffort = (env.WIZ_BROWSER_AUX_EFFORT ?? "medium").trim().toLowerCase();
  const effort = VALID_EFFORTS.has(rawEffort) ? rawEffort : "medium";
  return { model, effort, apiKey: env.OPENAI_API_KEY?.trim() ?? "" };
}

function readOutputText(body: ResponsesBody): string {
  if (typeof body.output_text === "string" && body.output_text.trim()) return body.output_text.trim();
  const parts: string[] = [];
  for (const item of body.output ?? []) {
    if (item.type !== "message") continue;
    for (const c of item.content ?? []) {
      if ((c.type === "output_text" || c.type === "text") && typeof c.text === "string") {
        parts.push(c.text);
      }
    }
  }
  return parts.join("").trim();
}

async function postResponses(
  purpose: AuxPurpose,
  instructions: string,
  input: unknown,
  recorder: Recorder,
  options: AuxOptions = {},
): Promise<string | null> {
  if (!isAuxEnabled()) return null;
  if (process.env.VITEST && !options.fetchFn) return null;
  const { model, effort, apiKey } = readAuxConfig();
  const doFetch = options.fetchFn ?? fetch;

  const t0 = Date.now();
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_AUX_TIMEOUT_MS);
  const reqSignal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  try {
    const res = await doFetch(RESPONSES_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ model, reasoning: { effort }, instructions, input }),
      signal: reqSignal,
    });
    const latency_ms = Date.now() - t0;
    const body = (await res.json()) as ResponsesBody;
    if (!res.ok) {
      recorder.event("aux_error", {
        provider: "openai",
        model,
        purpose,
        latency_ms,
        error: body.error?.message ?? `HTTP ${res.status}`,
      });
      return null;
    }
    const text = readOutputText(body);
    recorder.call({
      provider: "openai",
      model,
      purpose,
      latency_ms,
      input_tokens: body.usage?.input_tokens ?? 0,
      output_tokens: body.usage?.output_tokens ?? 0,
    });
    if (body.usage?.output_tokens_details?.reasoning_tokens) {
      recorder.event("aux_reasoning", {
        purpose,
        reasoning_tokens: body.usage.output_tokens_details.reasoning_tokens,
      });
    }
    return text || null;
  } catch (err) {
    if (options.signal?.aborted) throw err;
    recorder.event("aux_error", {
      provider: "openai",
      model,
      purpose,
      latency_ms: Date.now() - t0,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export function callAuxLlm(
  purpose: AuxPurpose,
  instructions: string,
  input: string,
  recorder: Recorder,
  options: AuxOptions = {},
): Promise<string | null> {
  return postResponses(purpose, instructions, input, recorder, options);
}

export function callAuxVisionLlm(
  purpose: AuxPurpose,
  instructions: string,
  textInput: string,
  jpegBase64: string,
  recorder: Recorder,
  options: AuxOptions = {},
): Promise<string | null> {
  if (!isAuxVisionEnabled()) return Promise.resolve(null);
  const imageUrl = /^data:image\//i.test(jpegBase64) ? jpegBase64 : `data:image/jpeg;base64,${jpegBase64}`;
  const input = [
    {
      role: "user",
      content: [
        { type: "input_text", text: textInput },
        { type: "input_image", image_url: imageUrl },
      ],
    },
  ];
  return postResponses(purpose, instructions, input, recorder, options);
}

/** Extracts exact goal-relevant facts from collected text using the auxiliary LLM. */
export async function extractWithAuxLlm(
  goal: string,
  contextText: string,
  recorder: Recorder,
  options: AuxOptions = {},
): Promise<string | null> {
  if (!contextText.trim() || !isAuxEnabled()) return null;
  const instructions = [
    "You are a precise data extraction helper for a browser agent.",
    "Given the user's goal and the full collected page/review/list/table text, extract ONLY the exact facts needed to answer the goal.",
    "Rules:",
    "- Copy names, titles, numbers, dates, and quotes verbatim from the provided text. Never invent or guess.",
    "- Check ratings/scores carefully (e.g., 2 out of 5 stars means <= 2 stars).",
    "- Exclude search noise or irrelevant items whose product category/type clearly does not match the goal's requested item.",
    "- When items include URLs and required specifications (such as capacity, dimensions, or compatibility) are not stated in the listing text, list the top candidate titles with their exact URLs so the caller can inspect them.",
    "- Keep the output concise, complete, and structured as a plain list or JSON-like summary so the host can answer immediately without re-reading the page.",
    "- If the provided text does not contain the answer, respond exactly: NOT_FOUND_IN_SCAN",
  ].join("\n");
  const input = `GOAL:\n${goal}\n\nCOLLECTED DATA:\n${contextText}`;
  const out = await callAuxLlm("aux_extract", instructions, input, recorder, options);
  if (!out || out === "NOT_FOUND_IN_SCAN") return null;
  return out;
}

export function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const cleaned = raw.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
