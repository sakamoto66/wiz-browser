/**
 * Layer 4 OpenAI-compatible pure-`fetch` helper client (`FetchHelperPolicy` & `createHelperFromEnv`).
 * Env-configured only (never reads `.env`), strips password fields, never sends cookies or StorageState,
 * and blocks live calls under `VITEST` unless an explicit `fetch` stub is provided.
 */

import { Agent, fetch as undiciFetch } from "undici";
import { sleepAbortable, toJson } from "../core/format.ts";
import {
  type HelperExtractInput,
  type HelperExtractResult,
  type HelperPolicy,
  type HelperReplanAdvice,
  type HelperReplanInput,
  type HelperStallInput,
  type HelperStep,
  type HelperStepInput,
  type HelperSynthesisInput,
  type HelperTurn,
  type ModelCall,
  modelCall,
  PolicyError,
  type ZoneKind,
} from "../core/types.ts";
import { groundedValues } from "./grounded.ts";
import { firstObject, parseStep, STEP_PROMPT, stepMessages } from "./helper-step.ts";

const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_MODEL = "gpt-4o-mini";
const TIMEOUT_MS = 30_000;
export const PASSWORD_FIELD_RE = /password|passwd|パスワード/i;

const VALID_ZONES = new Set<ZoneKind>([
  "HEADER_SEARCH",
  "CATEGORY_MENU",
  "SIDEBAR_FILTERS",
  "TOOLBAR_SORT",
  "ACCOUNT_ORDERS",
  "FORMS_INPUTS",
  "PAGINATION_TABS",
  "MAIN_CONTENT",
  "FOOTER",
]);

export type HelperFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  },
) => Promise<{ status: number; json(): Promise<unknown> }>;

export interface HelperOptions {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  fetch?: HelperFetch;
  signal?: AbortSignal;
}

const OPENAI_URL_RE = /^https:\/\/api\.openai\.com(\/|$)/i;

export function helperBaseUrl(given?: string): string {
  const base = given?.trim() || process.env.WIZ_BROWSER_HELPER_BASE_URL?.trim() || DEFAULT_BASE_URL;
  return base.replace(/\/+$/, "");
}

/** The key for `baseUrl`. OPENAI_API_KEY is sent to OpenAI only: any other address has to bring its own key. */
export function helperApiKey(baseUrl: string): string {
  const own = process.env.WIZ_BROWSER_HELPER_API_KEY?.trim();
  if (own) return own;
  return OPENAI_URL_RE.test(baseUrl) ? (process.env.OPENAI_API_KEY?.trim() ?? "") : "";
}

function isPasswordField(field: { label: string; role?: string }): boolean {
  if (field.role === "password") return true;
  return PASSWORD_FIELD_RE.test(field.label) || PASSWORD_FIELD_RE.test(field.role ?? "");
}

function unwrapScalars(items: unknown[]): unknown[] {
  return items.map((item) => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const vals = Object.values(item as Record<string, unknown>);
      return vals.length === 1 ? vals[0] : (vals.find((v) => typeof v === "string" || typeof v === "number") ?? item);
    }
    return item;
  });
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new PolicyError("Helper request aborted by shutdown.");
}

export class FetchHelperPolicy implements HelperPolicy {
  readonly name = "helper";
  calls: ModelCall[] = [];
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly model: string;
  private readonly fetchJson: HelperFetch;
  private readonly agent: Agent | null;
  private readonly signal?: AbortSignal;

  constructor(options: HelperOptions = {}) {
    this.baseUrl = helperBaseUrl(options.baseUrl);
    const apiKey = options.apiKey?.trim() || helperApiKey(this.baseUrl);
    if (!apiKey) throw new PolicyError("Helper API key is not set.");
    this.apiKey = apiKey;
    this.model = options.model?.trim() || process.env.WIZ_BROWSER_HELPER_MODEL?.trim() || DEFAULT_MODEL;
    this.signal = options.signal;

    if (options.fetch) {
      this.fetchJson = options.fetch;
      this.agent = null;
    } else {
      if (process.env.VITEST) {
        throw new PolicyError(
          "Refusing to create a live FetchHelperPolicy under Vitest without an explicit fetch stub.",
        );
      }
      const agent = new Agent({ allowH2: true });
      this.agent = agent;
      this.fetchJson = (url, init) => undiciFetch(url, { ...init, dispatcher: agent });
    }
  }

  config(): Record<string, unknown> {
    return { provider: "helper", model: this.model, base_url: this.baseUrl };
  }

  async close(): Promise<void> {
    await this.agent?.close();
  }

  async synthesizeValues(input: HelperSynthesisInput): Promise<Record<string, string>> {
    const safeFields = input.fields.filter((f) => !isPasswordField(f));
    if (safeFields.length === 0) return {};
    const safeExisting = input.existingValues.filter((v) => !PASSWORD_FIELD_RE.test(v.label));
    const allowedLabels = new Set(safeFields.map((f) => f.label));

    const data = await this.jsonChat(
      "synthesize_values",
      `You synthesize exact form field values to fulfill the user's browser goal.
Rules:
- Never fabricate passwords or credentials.
- Match requested format/placeholder/pattern (e.g. date formats like DD/MM/YYYY vs YYYY-MM-DD).
- For quoted strings in the goal, use the exact text without extra punctuation.
- Return ONLY JSON: {"values": {"<field_label>": "<string>"}}. Omit fields you cannot determine.`,
      toJson({
        goal: input.goal,
        fields: safeFields,
        existing_values: safeExisting,
        page_snippet: input.pageSnippet.slice(0, 1200),
        ...(input.facts ? { facts: input.facts } : {}),
      }),
      220,
    );

    const rawValues =
      data.values && typeof data.values === "object" && !Array.isArray(data.values)
        ? (data.values as Record<string, unknown>)
        : data;
    const out: Record<string, string> = {};
    for (const [label, val] of Object.entries(rawValues)) {
      if (!allowedLabels.has(label)) continue;
      if (typeof val === "string" && val.length > 0) out[label] = val;
      else if (typeof val === "number" && Number.isFinite(val)) out[label] = String(val);
    }
    return groundedValues(out, input);
  }

  async diagnoseStall(input: HelperStallInput): Promise<string | null> {
    const data = await this.jsonChat(
      "diagnose_stall",
      `You diagnose why a browser agent stalled on a page and give one concise actionable hint.
Return ONLY JSON: {"diagnosis": "<short hint or null>"}.`,
      toJson({
        goal: input.goal,
        url: input.url,
        title: input.title,
        recent_history: input.recentHistory.slice(-8),
        available_controls: input.availableControls.slice(0, 40),
        page_snippet: input.pageSnippet.slice(0, 1200),
        ...(input.facts ? { facts: input.facts } : {}),
      }),
      180,
    );
    return typeof data.diagnosis === "string" && data.diagnosis.trim() ? data.diagnosis.trim() : null;
  }

  async replanMidRun(input: HelperReplanInput): Promise<HelperReplanAdvice> {
    const data = await this.jsonChat(
      "replan_mid_run",
      `You are a mid-run strategic advisor for a browser agent.
Given the goal, current URL/title, history, and available controls, diagnose whether the agent is off-track or already has the answer.
Valid recommended_zone values: HEADER_SEARCH, CATEGORY_MENU, SIDEBAR_FILTERS, TOOLBAR_SORT, ACCOUNT_ORDERS, FORMS_INPUTS, PAGINATION_TABS, MAIN_CONTENT, FOOTER, or null.
Set already_has_answer=true ONLY if the requested information is already visibly answered on the page or in collected evidence (or genuinely absent on the site).
Return ONLY JSON: {"diagnosis":"...","next_strategy":"...","recommended_zone":null,"already_has_answer":false}.`,
      toJson({
        goal: input.goal,
        url: input.url,
        title: input.title,
        history: input.history.slice(-10),
        page_snippet: input.pageSnippet.slice(0, 1400),
        available_controls: input.availableControls.slice(0, 45),
        evidence_urls: input.evidenceUrls.slice(-8),
        ...(input.facts ? { facts: input.facts } : {}),
      }),
      220,
    );
    const rawZone = typeof data.recommended_zone === "string" ? data.recommended_zone.trim().toUpperCase() : "";
    const recommended_zone = VALID_ZONES.has(rawZone as ZoneKind) ? (rawZone as ZoneKind) : null;
    return {
      diagnosis: typeof data.diagnosis === "string" ? data.diagnosis : "",
      next_strategy: typeof data.next_strategy === "string" ? data.next_strategy : "",
      recommended_zone,
      already_has_answer: Boolean(data.already_has_answer),
    };
  }

  async extractStructured(input: HelperExtractInput): Promise<HelperExtractResult> {
    const schemaRule = input.asksForObjectKeys
      ? "The user explicitly requested object(s) with specific keys. Return object(s) containing ONLY those exact keys."
      : 'SCALARS ONLY! The user did NOT ask for JSON objects. Every element of retrieved_data MUST be a plain string or plain number (e.g. ["Flat Rate - Fixed"] or [365.42]). NEVER wrap scalars in objects!';

    const data = await this.jsonChat(
      "extract_structured",
      `Extract the exact final answer for the user's goal from the grounded browser captures below.
STRICT SCHEMA RULES:
1. Return JSON: {"status": "SUCCESS" | "NOT_FOUND_ERROR", "retrieved_data": [...]}.
2. retrieved_data MUST ALWAYS be a JSON array.
3. ${schemaRule}
4. If the requested information genuinely does NOT exist in the visited pages, return {"status": "NOT_FOUND_ERROR", "retrieved_data": []}.
5. Rely ONLY on the provided page captures. Never hallucinate.
6. If the user asks for ONE item (e.g. 'my latest order'), return an array of length 1.
7. For star ratings, check 'stars=X.X/5 stars' carefully (2 stars or below means <= 2.0/5 stars).`,
      toJson({
        goal: input.goal,
        asks_for_object_keys: input.asksForObjectKeys,
        collected_evidence: input.collectedEvidence.slice(-6),
      }),
      450,
    );

    const status = data.status === "NOT_FOUND_ERROR" ? "NOT_FOUND_ERROR" : "SUCCESS";
    const rawArr = Array.isArray(data.retrieved_data) ? data.retrieved_data : [];
    const retrieved_data = input.asksForObjectKeys ? rawArr : unwrapScalars(rawArr);
    return { status, retrieved_data };
  }

  async nextStep(input: HelperStepInput, earlier: readonly HelperTurn[]): Promise<HelperStep> {
    // The stand-in host: it keeps the conversation, gets to reason and has no output limit of ours, as a host.
    return parseStep(await this.jsonChat("next_step", STEP_PROMPT, stepMessages(input, earlier), null, "low"));
  }

  private async jsonChat(
    purpose: string,
    system: string,
    user: string | { role: string; content: string }[],
    maxTokens: number | null,
    effort: "none" | "low" = "none",
  ): Promise<Record<string, unknown>> {
    // GPT-5 and later, also under a provider prefix ("openai/…"): reasoning tokens would eat the small output limit.
    const isReasoningGpt = /(^|\/)gpt-[5-9]/i.test(this.model);
    const body: Record<string, unknown> = {
      model: this.model,
      messages: [
        { role: "system", content: system },
        ...(typeof user === "string" ? [{ role: "user", content: user }] : user),
      ],
      response_format: { type: "json_object" },
      ...(isReasoningGpt
        ? { max_completion_tokens: maxTokens ?? undefined, reasoning_effort: effort }
        : { max_tokens: maxTokens ?? undefined, temperature: 0 }),
    };

    const started = performance.now();
    const json = await this.postWithRetry(`${this.baseUrl}/chat/completions`, toJson(body));
    const latencyMs = Math.round(performance.now() - started);
    const obj = json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : {};
    const usage = (obj.usage && typeof obj.usage === "object" ? obj.usage : {}) as Record<string, unknown>;
    const promptTokens = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : null;
    const completionTokens = typeof usage.completion_tokens === "number" ? usage.completion_tokens : null;
    this.calls.push(modelCall("helper", this.model, purpose, latencyMs, promptTokens, completionTokens));

    const choices = Array.isArray(obj.choices) ? obj.choices : [];
    const first = choices[0] && typeof choices[0] === "object" ? (choices[0] as Record<string, unknown>) : {};
    const message =
      first.message && typeof first.message === "object" ? (first.message as Record<string, unknown>) : {};
    const content = typeof message.content === "string" ? message.content : "";
    if (!content.trim()) throw new PolicyError("Helper returned an empty response.");
    try {
      const parsed = JSON.parse(firstObject(content));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new PolicyError("Helper JSON response must be an object.");
      }
      return parsed as Record<string, unknown>;
    } catch (error) {
      if (error instanceof PolicyError) throw error;
      throw new PolicyError("Invalid Helper JSON response.");
    }
  }

  private async postWithRetry(url: string, body: string): Promise<unknown> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.signal?.aborted) throw abortError(this.signal);
      const signal = this.signal
        ? AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), this.signal])
        : AbortSignal.timeout(TIMEOUT_MS);
      let response: Awaited<ReturnType<HelperFetch>>;
      try {
        response = await this.fetchJson(url, { method: "POST", headers, body, signal });
      } catch {
        if (this.signal?.aborted) throw abortError(this.signal);
        throw new PolicyError("Helper connection failed.");
      }
      if (this.signal?.aborted) throw abortError(this.signal);
      if ([429, 503, 529].includes(response.status) && attempt < 2) {
        await sleepAbortable(500 * 2 ** attempt, this.signal);
        if (this.signal?.aborted) throw abortError(this.signal);
        continue;
      }
      if (response.status >= 400) {
        throw new PolicyError(`Helper returned HTTP ${response.status}.`, { http_status: response.status });
      }
      try {
        return await response.json();
      } catch {
        if (this.signal?.aborted) throw abortError(this.signal);
        throw new PolicyError("Invalid Helper response payload.");
      }
    }
    throw new PolicyError("Helper unavailable.");
  }
}

export function createHelperFromEnv(options: { signal?: AbortSignal } = {}): HelperPolicy | null {
  if (!helperApiKey(helperBaseUrl())) return null;
  return new FetchHelperPolicy(options);
}
