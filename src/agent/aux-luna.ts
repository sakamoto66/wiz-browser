/**
 * Optional opt-in auxiliary LLM helper (OpenAI Responses API).
 * Default OFF: active only when WIZ_BROWSER_AUX_LLM is `1`/`true` and OPENAI_API_KEY is set in the environment.
 * Scoped strictly to `aux_value` (missing field value) and `aux_extract` (post-scan summary extraction).
 */

import type { Recorder } from "../core/metrics.ts";
import type { Action } from "../core/types.ts";
import { type SectionKind, scanPaginatedSectionIfPresent } from "../scans/paginated-section.ts";
import type { Attempt } from "./attempt.ts";
import { readsReviews } from "./goal-intent.ts";
import type { Actor } from "./outcomes.ts";
import type { AgentState } from "./state.ts";

const RESPONSES_URL = "https://api.openai.com/v1/responses";
const DEFAULT_MODEL = "gpt-6-luna";
const VALID_EFFORTS = new Set(["low", "medium", "high"]);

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
  /** Test seam: explicit fetch implementation required when running under VITEST. */
  fetchFn?: typeof fetch;
}

/** True only when the user explicitly opts in via env var and provides OPENAI_API_KEY in the environment. */
export function isAuxEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = (env.WIZ_BROWSER_AUX_LLM ?? "").trim().toLowerCase();
  if (flag !== "1" && flag !== "true") return false;
  return Boolean(env.OPENAI_API_KEY?.trim());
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

async function callAuxLlm(
  purpose: "aux_extract" | "aux_value" | "aux_replan",
  instructions: string,
  input: string,
  recorder: Recorder,
  options: AuxOptions = {},
): Promise<string | null> {
  if (!isAuxEnabled()) return null;
  if (process.env.VITEST && !options.fetchFn) return null;
  const { model, effort, apiKey } = readAuxConfig();
  const doFetch = options.fetchFn ?? fetch;

  const t0 = Date.now();
  try {
    const res = await doFetch(RESPONSES_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        reasoning: { effort },
        instructions,
        input,
      }),
      signal: options.signal,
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

async function extractWithAuxLlm(
  goal: string,
  contextText: string,
  recorder: Recorder,
  options: AuxOptions = {},
): Promise<string | null> {
  if (!contextText.trim() || !isAuxEnabled()) return null;
  const instructions = [
    "You are a precise data extraction helper for a browser agent.",
    "Given the user's goal and the full collected page/review/list text, extract ONLY the exact facts needed to answer the goal.",
    "Rules:",
    "- Copy names, titles, numbers, dates, and quotes verbatim from the provided text. Never invent or guess.",
    "- Check ratings/scores carefully (e.g., 2 out of 5 stars means <= 2 stars).",
    "- Keep the output concise, complete, and structured as a plain list or JSON-like summary so the host can answer immediately without re-reading the page.",
    "- If the provided text does not contain the answer, respond exactly: NOT_FOUND_IN_SCAN",
  ].join("\n");
  const input = `GOAL:\n${goal}\n\nCOLLECTED DATA:\n${contextText}`;
  const out = await callAuxLlm("aux_extract", instructions, input, recorder, options);
  if (!out || out === "NOT_FOUND_IN_SCAN") return null;
  return out;
}

async function withAuxExtract(
  detail: string,
  goal: string,
  text: string | undefined,
  recorder: Recorder,
  options: AuxOptions = {},
  complete?: boolean,
): Promise<{ detail: string; extracted?: string }> {
  if (!text?.trim() || !isAuxEnabled()) return { detail };
  const extracted = await extractWithAuxLlm(goal, text, recorder, options);
  if (!extracted) return { detail };
  const meta = `[scan: ${detail}${complete !== undefined ? `; complete=${complete}` : ""}]`;
  return { detail: `${meta}\n\n[aux_extract]\n${extracted}`, extracted: `${meta}\n\n${extracted}` };
}

/** Run optional `aux_extract` on scanned list items when mode is `read_list` or `collect`. */
export async function withAuxListExtract(
  detail: string,
  mode: string,
  goal: string,
  items: unknown[],
  recorder: Recorder,
  options: AuxOptions = {},
  complete?: boolean,
): Promise<{ detail: string; extracted?: string }> {
  if ((mode !== "read_list" && mode !== "collect") || !isAuxEnabled()) return { detail };
  const listText = items.map((it) => JSON.stringify(it)).join("\n");
  return withAuxExtract(detail, goal, listText, recorder, options, complete);
}

/** Run paginated reviews/orders scans (0-Jev) and optionally attach `aux_extract` for review questions. */
export async function runSectionScansWithAux(
  run: Attempt,
  state: AgentState,
  browser: Actor,
  refuse: ((action: Action) => string | null) | null,
  pageUrl: string,
  step: number,
): Promise<{
  readOnly?: { kind: SectionKind; detail: string };
  detail?: string;
  extracted?: string;
  doneAfter?: boolean;
} | null> {
  const { plan, recorder } = run;
  const checks: [SectionKind, boolean, boolean][] = [
    ["reviews", !state.reviewsScanned && readsReviews(plan.goal), true],
    ["orders", !state.ordersScanned && /\border/i.test(plan.goal) && /order/i.test(pageUrl), false],
  ];
  for (const [kind, runIt, doneAfter] of checks) {
    const scanKey = `${kind}\n${pageUrl}`;
    if (!runIt || plan.scanned?.includes(scanKey)) continue;
    const sec = await scanPaginatedSectionIfPresent(browser, kind, refuse);
    run.throwIfAborted();
    if (sec.readOnlyDetail) return { readOnly: { kind, detail: sec.readOnlyDetail } };
    if (!sec.scanned) continue;
    plan.scanned = [...(plan.scanned ?? []), scanKey];
    if (kind === "reviews") state.reviewsScanned = true;
    else state.ordersScanned = true;
    recorder.metric({
      type: "auto_scan",
      attempt: run.number,
      step,
      mode: kind,
      rows: sec.rows,
      pages: sec.pages,
      scrolls: 0,
    });
    const out = await withAuxExtract(
      `scanned ${sec.rows} ${kind} across ${sec.pages} page(s)`,
      plan.goal,
      doneAfter ? sec.text : undefined,
      recorder,
      { signal: run.signal },
      sec.complete,
    );
    run.throwIfAborted();
    run.pushNote("recovery", `AUTO_SCAN_${kind.toUpperCase()}`, out.detail);
    return { detail: out.detail, ...(out.extracted ? { extracted: out.extracted } : {}), doneAfter };
  }
  return null;
}

/** Generate a single input field value from goal + current page context; returns null if user input is required. */
export async function generateValueWithAuxLuna(
  goal: string,
  pageUrl: string,
  pageText: string,
  field: Action,
  recorder: Recorder,
  options: AuxOptions = {},
): Promise<string | null> {
  if (!isAuxEnabled() || field.kind === "upload") return null;
  const label = String(field.label ?? field.name ?? "");
  const fieldType = String((field as { type?: string }).type ?? "");
  if (fieldType.toLowerCase() === "password" || /password/i.test(label)) return null;

  const instructions = [
    "You are a concise form-value helper for a browser agent.",
    "Return ONLY the exact string value to enter into the target field based on the goal and page text.",
    "No quotes, no explanation, no markdown.",
    "If the field requires private/personal user information (such as the user's own email address, password, phone, or payment info) that is NOT explicitly given in the goal or page text, return exactly: NONE",
  ].join("\n");
  const fieldInfo = JSON.stringify({
    kind: field.kind,
    label: field.label ?? null,
    name: field.name ?? null,
    placeholder: field.placeholder ?? null,
    options: field.options ?? null,
  });
  const input = `GOAL:\n${goal}\n\nURL:\n${pageUrl}\n\nTARGET FIELD:\n${fieldInfo}\n\nPAGE TEXT:\n${pageText}`;
  const out = await callAuxLlm("aux_value", instructions, input, recorder, options);
  if (!out || out.toUpperCase() === "NONE") return null;
  return out;
}

export interface AuxReplanVerdict {
  action: "continue" | "done" | "stop";
  hint: string;
}

export interface AuxReplanState {
  count: number;
  lastStep: number;
  sameUrlSteps: number;
  lastUrl: string;
}

/** One-line mid-run diagnosis when wandering or stuck: returns continue+hint, done, or stop. */
export async function maybeAuxReplan(
  run: Attempt,
  state: AuxReplanState,
  pageUrl: string,
  step: number,
  noEffectCount: Map<string, number>,
): Promise<AuxReplanVerdict | null> {
  state.sameUrlSteps = pageUrl === state.lastUrl ? state.sameUrlSteps + 1 : 0;
  state.lastUrl = pageUrl;
  const trigger =
    step === 6 ||
    step === 12 ||
    step === 18 ||
    state.sameUrlSteps >= 5 ||
    [...noEffectCount.values()].some((n) => n >= 2);
  if (!isAuxEnabled() || state.count >= 3 || step - state.lastStep < 5 || !trigger) return null;
  state.count += 1;
  state.lastStep = step;
  const instructions = [
    "You are a concise mid-run diagnostic helper for a browser agent that may be wandering or stuck.",
    'Respond with ONLY a single JSON object: {"action":"continue"|"done"|"stop","hint":"one short line"}.',
    '- Choose "done" ONLY if the current URL, title, and page text clearly prove the goal is already fully satisfied.',
    '- Choose "stop" if the goal cannot be completed from this site/flow or requires the host to rethink/report not found.',
    '- Choose "continue" otherwise, with a concrete 1-line hint telling the agent what to click/avoid next.',
    "No markdown, no code fences.",
  ].join("\n");
  const recent = run.history
    .slice(-10)
    .map((h) => `${String(h.operation ?? "")} ${String(h.action ?? "")} changed=${String(h.page_changed)}`)
    .join("\n");
  const text = String((run.page as { text?: string }).text ?? "");
  const input = `GOAL:\n${run.plan.goal}\n\nURL:\n${pageUrl}\nTITLE:\n${String(run.page.title ?? "")}\n\nRECENT STEPS:\n${recent}\n\nPAGE TEXT:\n${text.slice(0, 6000)}`;
  const raw = await callAuxLlm("aux_replan", instructions, input, run.recorder, { signal: run.signal });
  if (!raw) return null;
  let verdict: AuxReplanVerdict;
  try {
    const cleaned = raw.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
    const parsed = JSON.parse(cleaned) as { action?: string; hint?: string };
    const action =
      parsed.action === "done" || parsed.action === "stop" || parsed.action === "continue" ? parsed.action : "continue";
    verdict = { action, hint: typeof parsed.hint === "string" ? parsed.hint.trim().slice(0, 240) : "" };
  } catch {
    verdict = { action: "continue", hint: raw.slice(0, 200) };
  }
  run.recorder.event("aux_replan", { attempt: run.number, step, action: verdict.action, hint: verdict.hint });
  if (verdict.action === "continue" && verdict.hint) run.tacticalHints.push(`Replan hint: ${verdict.hint}`);
  return verdict;
}
