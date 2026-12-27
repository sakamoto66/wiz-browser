/**
 * hostless.toml: which model service a `hostless` call uses and which jobs the stand-in host takes.
 * User: $WIZ_BROWSER_HOME/hostless.toml. Project: the nearest .wiz-browser/hostless.toml, whose keys win.
 *
 * `[services]` is read from the user's file only: a project that could name an address would get the API key and the
 * page text sent to it. A service names the environment variable that holds its key, never the key.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { SessionError } from "../core/errors.ts";
import { quote } from "../core/format.ts";
import { isFile } from "../core/fs.ts";
import type { HelperJobs } from "../core/types.ts";
import { home, projectRoot } from "../core/workspace.ts";

export const HOSTLESS_FILE = "hostless.toml";

interface HelperService {
  base_url: string;
  api_key_env: string;
}

export interface HelperConfig {
  /** The service's name, "openai" when no file names one. */
  service: string;
  baseUrl: string;
  apiKeyEnv: string;
  model: string;
  /** For the stand-in's turns with a model that reasons. */
  effort: string;
  jobs: HelperJobs;
}

export const DEFAULT_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_MODEL = "gpt-4o-mini";
export const DEFAULT_EFFORT = "medium";

const BUILT_IN: Record<string, HelperService> = {
  openai: { base_url: DEFAULT_BASE_URL, api_key_env: "OPENAI_API_KEY" },
};

const OWNERS = ["host", "stand-in"] as const;
const EFFORTS = ["none", "low", "medium", "high"] as const;

/** The values each key of a table may have; a function checks a free string. */
type Rule = readonly string[] | ((value: string) => boolean);

const isAddress = (value: string): boolean => {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
  } catch {
    return false;
  }
};

const SERVICE_RULES: Record<string, Rule> = {
  base_url: isAddress,
  api_key_env: (v) => /^[A-Z_][A-Z0-9_]*$/.test(v),
};
const STAND_IN_RULES: Record<string, Rule> = {
  service: (v) => v.length > 0,
  model: (v) => v.length > 0,
  reasoning_effort: EFFORTS,
};
const JOB_RULES: Record<string, Rule> = {
  first_step: [...OWNERS, "none"],
  values: OWNERS,
  continue: OWNERS,
  answer: OWNERS,
};

function table(value: unknown, where: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SessionError(`${where} must be a table`);
  }
  return value as Record<string, unknown>;
}

function strings(value: unknown, rules: Record<string, Rule>, where: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, given] of Object.entries(table(value, where))) {
    const rule = Object.hasOwn(rules, key) ? rules[key] : undefined;
    if (!rule) throw new SessionError(`${where} has an unknown key ${quote(key)}`);
    const ok = typeof given === "string" && (typeof rule === "function" ? rule(given) : rule.includes(given));
    if (!ok) {
      const expected = typeof rule === "function" ? "a valid string" : `one of ${rule.map(quote).join(", ")}`;
      throw new SessionError(`${where}.${key} must be ${expected}`);
    }
    out[key] = given as string;
  }
  return out;
}

interface ConfigFile {
  services: Record<string, HelperService>;
  stand_in: Record<string, string>;
  jobs: Record<string, string>;
}

function readConfigFile(path: string, scope: "user" | "project"): ConfigFile {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(readFileSync(path, "utf8"));
  } catch (error) {
    throw new SessionError(`${path} is not valid TOML: ${error instanceof Error ? error.message : String(error)}`);
  }
  const known = ["services", "stand_in", "jobs"];
  const unknown = Object.keys(parsed).find((key) => !known.includes(key));
  if (unknown) throw new SessionError(`${path} has an unknown key ${quote(unknown)}`);
  if (scope === "project" && parsed.services !== undefined) {
    throw new SessionError(`${path}: [services] belongs in the user's ${HOSTLESS_FILE} only`);
  }
  const services: Record<string, HelperService> = {};
  for (const [name, value] of Object.entries(table(parsed.services, `${path}: services`))) {
    const where = `${path}: services.${name}`;
    const service = strings(value, SERVICE_RULES, where);
    if (!service.base_url || !service.api_key_env) {
      throw new SessionError(`${where} needs base_url and api_key_env`);
    }
    services[name] = { base_url: service.base_url, api_key_env: service.api_key_env };
  }
  return {
    services,
    stand_in: strings(parsed.stand_in, STAND_IN_RULES, `${path}: stand_in`),
    jobs: strings(parsed.jobs, JOB_RULES, `${path}: jobs`),
  };
}

export function loadHelperConfig(): HelperConfig {
  const project = projectRoot();
  const files: [string, "user" | "project"][] = [
    [join(home(), HOSTLESS_FILE), "user"],
    ...(project ? [[join(project, HOSTLESS_FILE), "project"] as [string, "project"]] : []),
  ];
  const read = files.filter(([path]) => isFile(path)).map(([path, scope]) => readConfigFile(path, scope));
  const services = Object.assign({}, BUILT_IN, ...read.map((f) => f.services)) as Record<string, HelperService>;
  const standIn: Record<string, string> = Object.assign({}, ...read.map((f) => f.stand_in));
  const jobs: Record<string, string> = Object.assign({}, ...read.map((f) => f.jobs));
  const name = standIn.service ?? "openai";
  const service = Object.hasOwn(services, name) ? services[name] : undefined;
  if (!service) throw new SessionError(`${HOSTLESS_FILE}: stand_in.service ${quote(name)} is not in [services]`);
  return {
    service: name,
    baseUrl: service.base_url.replace(/\/+$/, ""),
    apiKeyEnv: service.api_key_env,
    model: standIn.model ?? DEFAULT_MODEL,
    effort: standIn.reasoning_effort ?? DEFAULT_EFFORT,
    jobs: {
      firstStep: (jobs.first_step ?? "none") as HelperJobs["firstStep"],
      values: (jobs.values ?? "stand-in") as HelperJobs["values"],
      continue: (jobs.continue ?? "stand-in") as HelperJobs["continue"],
      answer: (jobs.answer ?? "stand-in") as HelperJobs["answer"],
    },
  };
}
