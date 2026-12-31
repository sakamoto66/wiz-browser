/**
 * One-shot OpenRouter chat-completions call over plain fetch (no SDK).
 * Retries only transient failures (429 / 5xx / network), with a per-call
 * timeout. The caller owns JSON parsing and the single repair retry.
 */

export const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash-1214";
export const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const MAX_RETRIES = 2;

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface LlmCallResult {
  text: string;
  usage?: TokenUsage;
}

export class LlmHttpError extends Error {
  readonly status: number;
  constructor(status: number, bodySnippet: string) {
    super(`OpenRouter ${status}: ${bodySnippet.slice(0, 200)}`);
    this.status = status;
  }
}

export interface CallLlmOptions {
  apiKey: string;
  model: string;
  system: string;
  user: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function extractText(body: unknown): string {
  const choices = (body as { choices?: { message?: { content?: unknown } }[] })?.choices;
  const content = choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""))
      .join("");
  }
  throw new Error("OpenRouter response has no message content.");
}

function extractUsage(body: unknown): TokenUsage | undefined {
  const usage = (body as { usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } })
    ?.usage;
  if (!usage) return undefined;
  return {
    promptTokens: usage.prompt_tokens ?? 0,
    completionTokens: usage.completion_tokens ?? 0,
    totalTokens: usage.total_tokens ?? 0,
  };
}

export async function callLlm(options: CallLlmOptions): Promise<LlmCallResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  const sleep = options.sleep ?? defaultSleep;
  let lastError: unknown;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) await sleep(250 * 2 ** (attempt - 1));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: options.model,
          temperature: 0,
          messages: [
            { role: "system", content: options.system },
            { role: "user", content: options.user },
          ],
        }),
        signal: controller.signal,
      });
      const bodyText = await response.text();
      if (!response.ok) {
        const error = new LlmHttpError(response.status, bodySnippetOf(bodyText));
        if (isRetryableStatus(response.status) && attempt < MAX_RETRIES) {
          lastError = error;
          continue;
        }
        throw error;
      }
      const body: unknown = JSON.parse(bodyText);
      return { text: extractText(body), usage: extractUsage(body) };
    } catch (error) {
      if (error instanceof LlmHttpError) throw error;
      // Timeouts (our AbortError) are not retried: re-calling would only eat the analyze deadline.
      if (error instanceof Error && error.name === "AbortError") throw error;
      lastError = error;
      if (attempt >= MAX_RETRIES) throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("LLM call failed.");
}

function bodySnippetOf(text: string): string {
  return text;
}
