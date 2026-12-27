/**
 * Layer 4 OpenAI-compatible pure-`fetch` helper client (`FetchHelperPolicy` & `createHelperFromEnv`).
 * Configured by hostless.toml with the key from the environment (never `.env`), strips password fields, never sends
 * cookies or StorageState,
 * and blocks live calls under `VITEST` unless an explicit `fetch` stub is provided.
 */

import { Agent, fetch as undiciFetch } from "undici";
import { toJson } from "../core/format.ts";
import {
  type HelperExtractInput,
  type HelperExtractResult,
  type HelperJobs,
  type HelperMessage,
  type HelperPolicy,
  type HelperReplanAdvice,
  type HelperReplanInput,
  type HelperReply,
  type HelperStallInput,
  type HelperSynthesisInput,
  type HelperToolDef,
  type ModelCall,
  modelCall,
  PolicyError,
  type ZoneKind,
} from "../core/types.ts";
import { groundedValues } from "./grounded.ts";
import { DEFAULT_BASE_URL, DEFAULT_EFFORT, DEFAULT_MODEL, loadHelperConfig } from "./helper-config.ts";
import { type HelperFetch, jsonObject, postWithRetry } from "./helper-transport.ts";

/** A turn of the stand-in host reasons before it answers, so it may take longer than the other calls. */
const CONVERSE_TIMEOUT_MS = 120_000;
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

export type { HelperFetch };

export interface HelperOptions {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  effort?: string;
  jobs?: HelperJobs;
  fetch?: HelperFetch;
  signal?: AbortSignal;
}

const OPENAI_URL_RE = /^https:\/\/api\.openai\.com(\/|$)/i;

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

export class FetchHelperPolicy implements HelperPolicy {
  readonly name = "helper";
  calls: ModelCall[] = [];
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly effort: string;
  readonly jobs?: HelperJobs;
  private readonly fetchJson: HelperFetch;
  private readonly agent: Agent | null;
  private readonly signal?: AbortSignal;

  constructor(options: HelperOptions) {
    const apiKey = options.apiKey.trim();
    if (!apiKey) throw new PolicyError("Helper API key is not set.");
    this.apiKey = apiKey;
    this.baseUrl = (options.baseUrl?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.model = options.model?.trim() || DEFAULT_MODEL;
    this.effort = options.effort ?? DEFAULT_EFFORT;
    this.jobs = options.jobs;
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

  /**
   * One turn of the stand-in host: it keeps the conversation, calls the host's tools, gets to reason and has no
   * output limit of ours, as a host. `only` forces that tool.
   */
  async converse(
    messages: readonly HelperMessage[],
    tools: readonly HelperToolDef[],
    only?: string,
  ): Promise<HelperReply> {
    // OpenAI's own chat completions refuses function tools together with reasoning.
    const effort = OPENAI_URL_RE.test(this.baseUrl) ? "none" : this.effort;
    const body = {
      model: this.model,
      messages,
      tools: tools.map((tool) => ({ type: "function", function: tool })),
      ...(only ? { tool_choice: { type: "function", function: { name: only } } } : {}),
      ...(this.reasons() ? { reasoning_effort: effort } : { temperature: 0 }),
    };
    const message = await this.chat("next_step", body, CONVERSE_TIMEOUT_MS);
    const raw = Array.isArray(message.tool_calls) ? (message.tool_calls as HelperMessage[]) : [];
    const calls = raw.map((call) => {
      const fn = (call.function ?? {}) as { name?: unknown; arguments?: unknown };
      const args = typeof fn.arguments === "string" && fn.arguments.trim() ? jsonObject(fn.arguments) : {};
      return { id: String(call.id ?? ""), name: String(fn.name ?? ""), args };
    });
    if (!calls.length && !String(message.content ?? "").trim()) {
      throw new PolicyError("Helper returned an empty response.");
    }
    // Sent back as it came: a reasoning model continues from what its message carries.
    return { message, calls };
  }

  /** GPT-5 and later, also under a provider prefix ("openai/…"): reasoning tokens would eat a small output limit. */
  private reasons(): boolean {
    return /(^|\/)gpt-[5-9]/i.test(this.model);
  }

  private async jsonChat(
    purpose: string,
    system: string,
    user: string,
    maxTokens: number,
  ): Promise<Record<string, unknown>> {
    const message = await this.chat(purpose, {
      model: this.model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      response_format: { type: "json_object" },
      ...(this.reasons()
        ? { max_completion_tokens: maxTokens, reasoning_effort: "none" }
        : { max_tokens: maxTokens, temperature: 0 }),
    });
    const content = typeof message.content === "string" ? message.content : "";
    if (!content.trim()) throw new PolicyError("Helper returned an empty response.");
    const parsed = jsonObject(content);
    if (!parsed) throw new PolicyError("Invalid Helper JSON response.");
    return parsed;
  }

  /** Posts one chat completion, counts its tokens and gives the assistant message. */
  private async chat(purpose: string, body: Record<string, unknown>, timeoutMs?: number): Promise<HelperMessage> {
    const started = performance.now();
    const url = `${this.baseUrl}/chat/completions`;
    const json = await postWithRetry(this.fetchJson, url, this.apiKey, toJson(body), this.signal, timeoutMs);
    const latencyMs = Math.round(performance.now() - started);
    const obj = json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : {};
    const usage = (obj.usage && typeof obj.usage === "object" ? obj.usage : {}) as Record<string, unknown>;
    const promptTokens = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : null;
    const completionTokens = typeof usage.completion_tokens === "number" ? usage.completion_tokens : null;
    this.calls.push(modelCall("helper", this.model, purpose, latencyMs, promptTokens, completionTokens));

    const choices = Array.isArray(obj.choices) ? obj.choices : [];
    const first = choices[0] && typeof choices[0] === "object" ? (choices[0] as Record<string, unknown>) : {};
    return first.message && typeof first.message === "object" ? (first.message as HelperMessage) : {};
  }
}

/** The helper hostless.toml describes, or null when the variable it names holds no key. */
export function createHelper(options: { signal?: AbortSignal } = {}): HelperPolicy | null {
  const config = loadHelperConfig();
  const apiKey = process.env[config.apiKeyEnv]?.trim();
  if (!apiKey) return null;
  const { baseUrl, model, effort, jobs } = config;
  return new FetchHelperPolicy({ ...options, apiKey, baseUrl, model, effort, jobs });
}
