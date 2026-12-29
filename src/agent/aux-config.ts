// biome-ignore-all lint/suspicious/noTemplateCurlyInString: ${VAR} is aux.json syntax.
/**
 * aux.json: auxiliary LLM and Vision model definitions, loaded strictly from user home ($WIZ_BROWSER_HOME/aux.json).
 * Project-level `.wiz-browser/aux.json` is intentionally ignored so untrusted repositories cannot silently
 * auto-enable aux endpoints or exfiltrate host environment variables, logged-in pages, or screenshots.
 *
 * Definitions are kept unexpanded: `${VAR}` is filled in only right before sending a request, so secrets are
 * never written to session state, run logs, or IPC arguments.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionError } from "../core/errors.ts";
import { quote } from "../core/format.ts";
import { isFile } from "../core/fs.ts";
import { home } from "../core/workspace.ts";

const AUX_PROTOCOLS = ["openai-responses", "openai-chat", "anthropic", "google"] as const;
export type AuxProtocol = (typeof AUX_PROTOCOLS)[number];

const AUX_REASONING = ["low", "medium", "high"] as const;
export type AuxReasoning = (typeof AUX_REASONING)[number];

export interface AuxModelDef {
  protocol: AuxProtocol;
  model: string;
  api_key?: string;
  url?: string;
  headers?: Record<string, string>;
  reasoning?: AuxReasoning;
  max_tokens?: number;
  timeout_ms?: number;
  vision?: boolean;
}

export interface AuxConfig {
  entries: Map<string, { def: AuxModelDef; source: string }>;
  /** Default text aux model when neither runtime arg nor WIZ_BROWSER_AUX names one. */
  fallback: string | null;
  /** Default vision aux model when neither runtime arg nor WIZ_BROWSER_AUX_VISION names one. */
  visionFallback: string | null;
}

export interface AuxSelection {
  /** Runtime override for text aux model (name from aux.json, or "off"). */
  aux?: string;
  /** Runtime override for vision aux model (name from aux.json, or "off"). */
  auxVision?: string;
}

export interface ResolvedAuxModel {
  name: string;
  def: AuxModelDef;
  source: string;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
const VARIABLE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

// --- Validation ------------------------------------------------------------------------------

type Check = (value: unknown, where: string) => void;

function fail(where: string, expected: string): never {
  throw new SessionError(`${where} must be ${expected}`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const text: Check = (value, where) => {
  if (typeof value !== "string" || !value.trim()) fail(where, "a non-empty string");
};
const flag: Check = (value, where) => {
  if (typeof value !== "boolean") fail(where, "true or false");
};
const positiveInt: Check = (value, where) => {
  if (!Number.isInteger(value) || (value as number) <= 0) fail(where, "a positive integer");
};
const table: Check = (value, where) => {
  if (!isObject(value) || Object.values(value).some((v) => typeof v !== "string")) fail(where, "an object of strings");
};
const oneOf =
  (choices: readonly string[]): Check =>
  (value, where) => {
    if (typeof value !== "string" || !choices.includes(value)) {
      fail(where, `one of ${choices.map(quote).join(", ")}`);
    }
  };
const anything: Check = () => {};

/** An object with these keys only; a name ending in ! is required. */
function shape(keys: Record<string, Check>): Check {
  return (value, where) => {
    if (!isObject(value)) fail(where, "an object");
    const known = new Map(Object.entries(keys).map(([key, check]) => [key.replace(/!$/, ""), { key, check }]));
    for (const name of Object.keys(value)) {
      if (!known.has(name)) throw new SessionError(`${where} has an unknown key ${quote(name)}`);
    }
    for (const [name, { key, check }] of known) {
      if (value[name] !== undefined) check(value[name], `${where}.${name}`);
      else if (key.endsWith("!")) throw new SessionError(`${where}.${name} is required`);
    }
  };
}

const MODEL_SHAPE = shape({
  "protocol!": oneOf(AUX_PROTOCOLS),
  "model!": text,
  api_key: text,
  url: text,
  headers: table,
  reasoning: oneOf(AUX_REASONING),
  max_tokens: positiveInt,
  timeout_ms: positiveInt,
  vision: flag,
});

const FILE_SHAPE = shape({
  default: text,
  default_vision: text,
  models: anything,
});

function validateAuxUrl(raw: string, where: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed.replace(/\{model\}/g, "model"));
  } catch {
    throw new SessionError(`${where} must be a valid http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SessionError(`${where} must use http: or https: protocol (got ${quote(parsed.protocol)})`);
  }
  return trimmed;
}

function checkModelDef(value: unknown, where: string): AuxModelDef {
  MODEL_SHAPE(value, where);
  const def = value as AuxModelDef;
  if (def.url !== undefined && !def.url.includes("${")) {
    validateAuxUrl(def.url, `${where}.url`);
  }
  return def;
}

// --- Loading ---------------------------------------------------------------------------------

function readConfigFile(path: string, into: AuxConfig): void {
  if (!isFile(path)) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new SessionError(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  FILE_SHAPE(parsed, path);
  const {
    default: fallback,
    default_vision: visionFallback,
    models = {},
  } = parsed as {
    default?: string;
    default_vision?: string;
    models?: unknown;
  };
  if (!isObject(models)) fail(`${path}: models`, "an object");
  for (const [name, def] of Object.entries(models)) {
    if (!NAME.test(name) || name.toLowerCase() === "off") {
      throw new SessionError(`${path}: ${quote(name)} is not a valid aux model name`);
    }
    into.entries.set(name, { def: checkModelDef(def, `${path}: models.${name}`), source: path });
  }
  if (fallback !== undefined) into.fallback = fallback.trim();
  if (visionFallback !== undefined) into.visionFallback = visionFallback.trim();
}

function configPaths(): string[] {
  return [join(home(), "aux.json")];
}

/** Reads ~/.wiz-browser/aux.json on each call so edits apply without restart (never reads project aux.json). */
export function loadAuxConfig(): AuxConfig {
  const config: AuxConfig = { entries: new Map(), fallback: null, visionFallback: null };
  for (const path of configPaths()) readConfigFile(path, config);
  return config;
}

export function auxModelNames(config: AuxConfig = loadAuxConfig()): string[] {
  return [...config.entries.keys()];
}

// --- Expansion -------------------------------------------------------------------------------

/** Fills `${VAR}` and `${VAR:-default}`. An unset variable without a default stops, naming the variable only. */
export function expandAux(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(VARIABLE, (_match, name: string, fallback: string | undefined) => {
    const found = env[name];
    if (found) return found;
    if (fallback !== undefined) return fallback;
    throw new SessionError(`The environment variable ${name} is not set (used in aux.json)`);
  });
}

function expandAuxHeaders(
  headers: Record<string, string> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return Object.fromEntries(Object.entries(headers ?? {}).map(([key, value]) => [key, expandAux(value, env)]));
}

/** Expands all `${VAR}` references in a model definition without mutating or returning secrets to logs. */
export function expandAuxModel(
  def: AuxModelDef,
  env: NodeJS.ProcessEnv = process.env,
): { apiKey: string; url?: string; headers: Record<string, string> } {
  const apiKey = def.api_key ? expandAux(def.api_key, env).trim() : "";
  const url = def.url ? validateAuxUrl(expandAux(def.url, env), "aux.json url") : undefined;
  const headers = expandAuxHeaders(def.headers, env);
  return { apiKey, ...(url ? { url } : {}), headers };
}

// --- Resolution ------------------------------------------------------------------------------

function pickRawName(
  kind: "llm" | "vision",
  config: AuxConfig,
  selection: AuxSelection | undefined,
  env: NodeJS.ProcessEnv,
): string | null {
  const runtime = kind === "llm" ? selection?.aux : selection?.auxVision;
  const envVal = kind === "llm" ? env.WIZ_BROWSER_AUX : env.WIZ_BROWSER_AUX_VISION;
  const fallback = kind === "llm" ? config.fallback : config.visionFallback;
  for (const candidate of [runtime, envVal, fallback]) {
    const trimmed = candidate?.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

/**
 * Resolves the active auxiliary model for `"llm"` or `"vision"`.
 * Order: runtime arg (`aux` / `aux_vision`) -> env (`WIZ_BROWSER_AUX` / `WIZ_BROWSER_AUX_VISION`) ->
 * `aux.json` (`default` / `default_vision`) -> off (`null`).
 */
export function resolveAuxModel(
  kind: "llm" | "vision",
  selection?: AuxSelection,
  env: NodeJS.ProcessEnv = process.env,
  config: AuxConfig = loadAuxConfig(),
): ResolvedAuxModel | null {
  const name = pickRawName(kind, config, selection, env);
  if (!name || name.toLowerCase() === "off") return null;
  const entry = config.entries.get(name);
  if (!entry) {
    const available = auxModelNames(config);
    const list = available.length ? available.join(", ") : "(none configured in aux.json)";
    throw new SessionError(`Unknown aux model ${quote(name)}. Available: ${list}`);
  }
  if (kind === "vision" && !entry.def.vision) {
    throw new SessionError(`Aux model ${quote(name)} does not support vision (set "vision": true in aux.json)`);
  }
  return { name, def: entry.def, source: entry.source };
}

/** Validates both text and vision aux selections (and their required env vars) up front. */
export function validateAuxSelection(selection?: AuxSelection, env: NodeJS.ProcessEnv = process.env): void {
  const config = loadAuxConfig();
  for (const kind of ["llm", "vision"] as const) {
    const resolved = resolveAuxModel(kind, selection, env, config);
    if (resolved) expandAuxModel(resolved.def, env);
  }
}
