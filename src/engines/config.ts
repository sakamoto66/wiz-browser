/**
 * browsers.json: the browsers a user or a project defines, in the shape of an MCP server list.
 * User: $WIZ_BROWSER_HOME/browsers.json. Project: the nearest .wiz-browser/browsers.json. A project entry replaces
 * the user's entry of the same name whole, and either replaces a built-in Chrome of that name.
 *
 * Definitions are kept unexpanded: `${VAR}` is filled in only when a browser is started or reached, so a secret is
 * never written to the session state.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionError } from "../core/errors.ts";
import { quote } from "../core/format.ts";
import { isFile } from "../core/fs.ts";
import { home, projectRoot } from "../core/workspace.ts";

interface Command {
  command: string;
  args?: string[];
}

/** The built-ins a definition can be based on. */
const REFS = ["chrome", "chrome:windows", "headless-shell"] as const;

/**
 * A command that serves CDP, running for the session. With `ref`, the built-in of that name (assets/browsers.json)
 * with the keys written here over it, and these args added to its own.
 */
export interface LocalDef extends Command {
  type: "local";
  ref?: (typeof REFS)[number];
  env?: Record<string, string>;
  /** Where it answers; {port} is the free port it was given. Default: the Chrome-style http://127.0.0.1:{port}. */
  url?: string;
  /** Run when the session ends, for what killing the command does not end (a container). */
  stop?: Command;
  /**
   * How the browser is given a saved profile's folder ({profile}, or {data_dir}). Without it, it has no saved profile.
   * folder: where the built-in Chrome keeps its profiles; only the built-ins say it.
   */
  profile?: { args: string[]; folder?: string };
  /** How the browser is told to show its window. Without it, it has none. */
  headed?: { args: string[] };
  /** Added when no window is asked for. */
  headless?: { args: string[] };
  startup_ms?: number;
  /** The page needs the snapshot's compat mode (no real layout or input). */
  compat?: boolean;
  /** Drop repeated Target.attachedToTarget events through a localhost relay. */
  dedupe_targets?: boolean;
  /** Its CDP Fetch pauses every document request, so allowed_domains can be enforced. */
  allowed_domains?: boolean;
}

interface HttpRequest {
  method?: string;
  url: string;
  headers?: Record<string, string>;
}

/** A browser somewhere else: a CDP address, or an API that makes one per session. */
export interface RemoteDef {
  type: "remote";
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  session?: {
    create: HttpRequest & { body?: unknown };
    /** The field of the reply that holds the CDP URL. */
    url_from: string;
    /** The field of the reply that names the session, for {session_id} in delete. */
    id_from?: string;
    delete?: HttpRequest;
  };
  startup_ms?: number;
  compat?: boolean;
  dedupe_targets?: boolean;
  /** A folder on the browser's machine that it may download into and read from: it allows `download_dir`. */
  remote_tmp_dir?: string;
}

export type BrowserDef = LocalDef | RemoteDef;

export interface Browsers {
  entries: Map<string, { def: BrowserDef; source: string }>;
  /** The browser used when neither the call nor WIZ_BROWSER_ENGINE names one. */
  fallback: string | null;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;

// --- Validation ------------------------------------------------------------------------------

type Check = (value: unknown, where: string) => void;

function fail(where: string, expected: string): never {
  throw new SessionError(`${where} must be ${expected}`);
}

const text: Check = (value, where) => {
  if (typeof value !== "string" || !value) fail(where, "a non-empty string");
};
const flag: Check = (value, where) => {
  if (typeof value !== "boolean") fail(where, "true or false");
};
const millis: Check = (value, where) => {
  if (!Number.isInteger(value) || (value as number) <= 0) fail(where, "a positive integer");
};
const texts: Check = (value, where) => {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) fail(where, "an array of strings");
};
const table: Check = (value, where) => {
  if (!isObject(value) || Object.values(value).some((v) => typeof v !== "string")) fail(where, "an object of strings");
};
const anything: Check = () => {};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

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

const command = { "command!": text, args: texts };
const request = { method: text, "url!": text, headers: table };
const shared = { "type!": text, env: table };

const LOCAL = {
  ...shared,
  "command!": text,
  args: texts,
  url: text,
  stop: shape(command),
  profile: shape({ "args!": texts }),
  headed: shape({ "args!": texts }),
  headless: shape({ "args!": texts }),
  startup_ms: millis,
  compat: flag,
  dedupe_targets: flag,
  allowed_domains: flag,
};

const reference: Check = (value, where) => {
  if (!REFS.some((name) => name === value)) fail(where, `one of ${REFS.map(quote).join(", ")}`);
};
/** `local` with `ref`: every key is optional. */
const { "command!": _required, ...optional } = LOCAL;
const BASED: Check = shape({ ...optional, ref: reference, command: text });

const TYPES: Record<BrowserDef["type"], Check> = {
  local: shape(LOCAL),
  remote: shape({
    ...shared,
    url: text,
    headers: table,
    session: shape({
      "create!": shape({ ...request, body: anything }),
      "url_from!": text,
      id_from: text,
      delete: shape(request),
    }),
    startup_ms: millis,
    compat: flag,
    dedupe_targets: flag,
    remote_tmp_dir: text,
  }),
};

function checkDef(value: unknown, where: string): BrowserDef {
  const type = isObject(value) ? value.type : undefined;
  if (typeof type !== "string" || !Object.hasOwn(TYPES, type)) fail(`${where}.type`, '"local" or "remote"');
  const ref = type === "local" ? (value as { ref?: unknown }).ref : undefined;
  (ref === undefined ? TYPES[type as BrowserDef["type"]] : BASED)(value, where);
  const def = value as BrowserDef;
  if (def.type === "remote") {
    if (Boolean(def.url) === Boolean(def.session)) throw new SessionError(`${where} needs either url or session`);
    if (def.session && (def.compat || def.dedupe_targets)) {
      throw new SessionError(`${where}: compat and dedupe_targets need url, not session`);
    }
    if (def.dedupe_targets && def.headers) {
      throw new SessionError(`${where}: dedupe_targets cannot send headers`);
    }
  }
  return def.type === "local" && def.ref ? basedOn(def) : def;
}

// --- Built-ins -------------------------------------------------------------------------------

/** chrome, chrome:windows and headless-shell, as this package defines them. */
export function builtinDefs(): Record<(typeof REFS)[number], LocalDef> {
  const path = new URL("../../assets/browsers.json", import.meta.url);
  return (JSON.parse(readFileSync(path, "utf8")) as { browsers: ReturnType<typeof builtinDefs> }).browsers;
}

function basedOn(def: LocalDef): LocalDef {
  const base = builtinDefs()[def.ref as (typeof REFS)[number]];
  const profile = def.profile ? { ...base.profile, ...def.profile } : base.profile;
  return {
    ...base,
    ...def,
    args: [...(base.args ?? []), ...(def.args ?? [])],
    env: { ...base.env, ...def.env },
    ...(profile ? { profile } : {}),
  };
}

// --- Loading ---------------------------------------------------------------------------------

function read(path: string, into: Browsers): void {
  if (!isFile(path)) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new SessionError(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  shape({ default: text, browsers: anything })(parsed, path);
  const { default: fallback, browsers = {} } = parsed as { default?: string; browsers?: unknown };
  if (!isObject(browsers)) fail(`${path}: browsers`, "an object");
  for (const [name, def] of Object.entries(browsers)) {
    if (!NAME.test(name) || name === "auto") throw new SessionError(`${path}: ${quote(name)} is not a browser name`);
    into.entries.set(name, { def: checkDef(def, `${path}: browsers.${name}`), source: path });
  }
  if (fallback) into.fallback = fallback;
}

/** Definitions added by code in this process (the research runners); files replace them. */
const registered = new Map<string, BrowserDef>();

export function registerBrowser(name: string, def: BrowserDef): void {
  registered.set(name, checkDef(def, name));
}

function configPaths(): string[] {
  const project = projectRoot();
  const user = join(home(), "browsers.json");
  return project ? [...new Set([user, join(project, "browsers.json")])] : [user];
}

/** Reads the files on each call, so an edit takes effect without restarting the server. */
export function loadBrowsers(): Browsers {
  const browsers: Browsers = { entries: new Map(), fallback: null };
  for (const [name, def] of registered) browsers.entries.set(name, { def, source: "built in" });
  for (const path of configPaths()) read(path, browsers);
  return browsers;
}

// --- Expansion -------------------------------------------------------------------------------

const VARIABLE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/** Fills `${VAR}` and `${VAR:-default}`. An unset variable without a default stops, naming the variable only. */
export function expand(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(VARIABLE, (_match, name: string, fallback: string | undefined) => {
    const found = env[name];
    if (found) return found;
    if (fallback !== undefined) return fallback;
    throw new SessionError(`The environment variable ${name} is not set (used in browsers.json)`);
  });
}

/** The process environment with the definition's env over it. */
export function browserEnv(def: BrowserDef): NodeJS.ProcessEnv {
  const added = Object.entries(def.env ?? {}).map(([key, value]) => [key, expand(value, process.env)]);
  return { ...process.env, ...Object.fromEntries(added) };
}

export function expandAll(values: Record<string, string> | undefined, env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(values ?? {}).map(([key, value]) => [key, expand(value, env)]));
}
