/**
 * Thin zero-dependency `fetch` request/response adapters for the 4 standard auxiliary LLM wire protocols:
 * - `openai-responses`: OpenAI Responses API (/v1/responses)
 * - `openai-chat`: OpenAI Chat Completions compatible (/v1/chat/completions; OpenRouter, Ollama, vLLM, LiteLLM, Azure, etc.)
 * - `anthropic`: Anthropic Messages API (/v1/messages)
 * - `google`: Google Gemini generateContent (/v1beta/models/{model}:generateContent)
 */

import type { AuxModelDef, AuxProtocol, AuxReasoning } from "./aux-config.ts";

export interface AuxRequest {
  instructions: string;
  text: string;
  imageBase64?: string;
}

export interface AuxExpandedConnection {
  apiKey: string;
  url?: string;
  headers: Record<string, string>;
}

export interface AuxHttpRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export interface AuxParsedResponse {
  text: string;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

const DEFAULT_URLS: Record<AuxProtocol, string> = {
  "openai-responses": "https://api.openai.com/v1/responses",
  "openai-chat": "https://api.openai.com/v1/chat/completions",
  anthropic: "https://api.anthropic.com/v1/messages",
  google: "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
};

const THINKING_BUDGET: Record<AuxReasoning, number> = {
  low: 1024,
  medium: 2048,
  high: 4096,
};

function parseImage(imageBase64: string): { mediaType: string; data: string; dataUri: string } {
  const match = imageBase64.match(/^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i);
  if (match) {
    return { mediaType: match[1].toLowerCase(), data: match[2], dataUri: imageBase64 };
  }
  return { mediaType: "image/jpeg", data: imageBase64, dataUri: `data:image/jpeg;base64,${imageBase64}` };
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function buildOpenAiResponses(def: AuxModelDef, req: AuxRequest, conn: AuxExpandedConnection): AuxHttpRequest {
  const url = conn.url ?? DEFAULT_URLS["openai-responses"];
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : {}),
    ...conn.headers,
  };
  const input = req.imageBase64
    ? [
        {
          role: "user",
          content: [
            { type: "input_text", text: req.text },
            { type: "input_image", image_url: parseImage(req.imageBase64).dataUri },
          ],
        },
      ]
    : req.text;
  const body: Record<string, unknown> = {
    model: def.model,
    instructions: req.instructions,
    input,
    ...(def.reasoning ? { reasoning: { effort: def.reasoning } } : {}),
    ...(def.max_tokens ? { max_output_tokens: def.max_tokens } : {}),
  };
  return { url, headers, body };
}

function parseOpenAiResponses(raw: unknown): AuxParsedResponse {
  const body = asObject(raw);
  let text = typeof body.output_text === "string" ? body.output_text.trim() : "";
  if (!text && Array.isArray(body.output)) {
    const parts: string[] = [];
    for (const item of body.output) {
      const obj = asObject(item);
      if (obj.type !== "message" || !Array.isArray(obj.content)) continue;
      for (const content of obj.content) {
        const c = asObject(content);
        if ((c.type === "output_text" || c.type === "text") && typeof c.text === "string") parts.push(c.text);
      }
    }
    text = parts.join("").trim();
  }
  const usage = asObject(body.usage);
  const details = asObject(usage.output_tokens_details);
  return {
    text,
    inputTokens: num(usage.input_tokens),
    outputTokens: num(usage.output_tokens),
    reasoningTokens: num(details.reasoning_tokens),
  };
}

function buildOpenAiChat(def: AuxModelDef, req: AuxRequest, conn: AuxExpandedConnection): AuxHttpRequest {
  const url = conn.url ?? DEFAULT_URLS["openai-chat"];
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : {}),
    ...conn.headers,
  };
  const userContent = req.imageBase64
    ? [
        { type: "text", text: req.text },
        { type: "image_url", image_url: { url: parseImage(req.imageBase64).dataUri } },
      ]
    : req.text;
  const body: Record<string, unknown> = {
    model: def.model,
    messages: [
      { role: "system", content: req.instructions },
      { role: "user", content: userContent },
    ],
    ...(def.reasoning ? { reasoning_effort: def.reasoning } : {}),
    ...(def.max_tokens ? { max_tokens: def.max_tokens } : {}),
  };
  return { url, headers, body };
}

function parseOpenAiChat(raw: unknown): AuxParsedResponse {
  const body = asObject(raw);
  const first = Array.isArray(body.choices) ? asObject(body.choices[0]) : {};
  const msg = asObject(first.message);
  let text = "";
  if (typeof msg.content === "string") {
    text = msg.content.trim();
  } else if (Array.isArray(msg.content)) {
    text = msg.content
      .map((part) => {
        const p = asObject(part);
        return p.type === "text" && typeof p.text === "string" ? p.text : "";
      })
      .join("")
      .trim();
  }
  const usage = asObject(body.usage);
  const details = asObject(usage.completion_tokens_details);
  return {
    text,
    inputTokens: num(usage.prompt_tokens),
    outputTokens: num(usage.completion_tokens),
    reasoningTokens: num(details.reasoning_tokens),
  };
}

function buildAnthropic(def: AuxModelDef, req: AuxRequest, conn: AuxExpandedConnection): AuxHttpRequest {
  const url = conn.url ?? DEFAULT_URLS.anthropic;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
    ...(conn.apiKey ? { "x-api-key": conn.apiKey } : {}),
    ...conn.headers,
  };
  const budget = def.reasoning ? THINKING_BUDGET[def.reasoning] : 0;
  const maxTokens = budget > 0 ? Math.max(def.max_tokens ?? budget + 2048, budget + 1024) : (def.max_tokens ?? 2048);
  const userContent = req.imageBase64
    ? (() => {
        const img = parseImage(req.imageBase64);
        return [
          { type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data } },
          { type: "text", text: req.text },
        ];
      })()
    : req.text;
  const body: Record<string, unknown> = {
    model: def.model,
    system: req.instructions,
    max_tokens: maxTokens,
    messages: [{ role: "user", content: userContent }],
    ...(budget > 0 ? { thinking: { type: "enabled", budget_tokens: budget } } : {}),
  };
  return { url, headers, body };
}

function parseAnthropic(raw: unknown): AuxParsedResponse {
  const body = asObject(raw);
  const parts: string[] = [];
  if (Array.isArray(body.content)) {
    for (const item of body.content) {
      const c = asObject(item);
      if (c.type === "text" && typeof c.text === "string") parts.push(c.text);
    }
  }
  const usage = asObject(body.usage);
  return {
    text: parts.join("").trim(),
    inputTokens: num(usage.input_tokens),
    outputTokens: num(usage.output_tokens),
    reasoningTokens: 0,
  };
}

function buildGoogle(def: AuxModelDef, req: AuxRequest, conn: AuxExpandedConnection): AuxHttpRequest {
  const template = conn.url ?? DEFAULT_URLS.google;
  const url = template.replaceAll("{model}", encodeURIComponent(def.model));
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(conn.apiKey ? { "x-goog-api-key": conn.apiKey } : {}),
    ...conn.headers,
  };
  const parts: Record<string, unknown>[] = [{ text: req.text }];
  if (req.imageBase64) {
    const img = parseImage(req.imageBase64);
    parts.push({ inlineData: { mimeType: img.mediaType, data: img.data } });
  }
  const generationConfig: Record<string, unknown> = {
    ...(def.max_tokens ? { maxOutputTokens: def.max_tokens } : {}),
    ...(def.reasoning ? { thinkingConfig: { thinkingBudget: THINKING_BUDGET[def.reasoning] } } : {}),
  };
  const body: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: req.instructions }] },
    contents: [{ role: "user", parts }],
    ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
  };
  return { url, headers, body };
}

function parseGoogle(raw: unknown): AuxParsedResponse {
  const body = asObject(raw);
  const first = Array.isArray(body.candidates) ? asObject(body.candidates[0]) : {};
  const content = asObject(first.content);
  const parts: string[] = [];
  if (Array.isArray(content.parts)) {
    for (const part of content.parts) {
      const p = asObject(part);
      if (typeof p.text === "string" && !p.thought) parts.push(p.text);
    }
  }
  const usage = asObject(body.usageMetadata);
  return {
    text: parts.join("").trim(),
    inputTokens: num(usage.promptTokenCount),
    outputTokens: num(usage.candidatesTokenCount),
    reasoningTokens: num(usage.thoughtsTokenCount),
  };
}

/** Builds an HTTP request for the configured auxiliary model protocol. */
export function buildAuxHttpRequest(def: AuxModelDef, req: AuxRequest, conn: AuxExpandedConnection): AuxHttpRequest {
  switch (def.protocol) {
    case "openai-responses":
      return buildOpenAiResponses(def, req, conn);
    case "openai-chat":
      return buildOpenAiChat(def, req, conn);
    case "anthropic":
      return buildAnthropic(def, req, conn);
    case "google":
      return buildGoogle(def, req, conn);
  }
}

/** Parses a protocol response JSON into normalized text and token counts. */
export function parseAuxHttpResponse(protocol: AuxProtocol, raw: unknown): AuxParsedResponse {
  switch (protocol) {
    case "openai-responses":
      return parseOpenAiResponses(raw);
    case "openai-chat":
      return parseOpenAiChat(raw);
    case "anthropic":
      return parseAnthropic(raw);
    case "google":
      return parseGoogle(raw);
  }
}

/** Extracts a concise error message from an error JSON payload across all 4 protocols. */
export function extractAuxError(raw: unknown, status: number): string {
  const body = asObject(raw);
  const err = body.error;
  if (typeof err === "string" && err.trim()) return err.trim();
  const errObj = asObject(err);
  if (typeof errObj.message === "string" && errObj.message.trim()) return errObj.message.trim();
  if (typeof body.message === "string" && body.message.trim()) return body.message.trim();
  return `HTTP ${status}`;
}
