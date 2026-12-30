/** Playbook and site-profile schema types, ID/URL validation, parameter helpers, and TOML parsing/serialization. */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse as parseToml } from "smol-toml";
import { PlaybookError } from "../../core/errors.ts";
import { isLocalHostname } from "../../core/hosts.ts";
import {
  type PlaybookFallback,
  type PlaybookKind,
  type PlaybookOutput,
  type PlaybookStep,
  parseFallback,
  parseKind,
  parseOutput,
  parseSteps,
  parseStopIf,
  parseWaitMs,
  type StopRule,
  stepParamTexts,
  stepToSummary,
} from "./steps.ts";

export type {
  PlaybookFallback,
  PlaybookKind,
  PlaybookOutput,
  PlaybookStep,
  PlaybookStepInput,
  StopRule,
  StopRuleInput,
} from "./steps.ts";
export { parseFallback, parseSteps, parseStopIf, parseWaitMs, stepToSummary } from "./steps.ts";
export { validatePlaybookRules } from "./validate.ts";

type PlaybookStatus = "draft" | "approved";
export type PlaybookMode = "normal" | "read_only";
export type PlaybookScope = "project" | "user";

export interface SitePage {
  url: string;
  purpose: string;
}

export interface SiteLogin {
  required: boolean;
  url?: string;
}

export interface SiteProfile {
  site: string;
  title: string;
  description: string;
  status: PlaybookStatus;
  base_url: string;
  /** Hostnames used for auto-matching this site (never enforced as allowed_domains). */
  domains: string[];
  /** Explicit host allowlist enforced during navigation (opt-in security boundary). */
  allowed_domains: string[];
  viewport?: string;
  focus?: string[];
  skip?: string[];
  login?: SiteLogin;
  pages: SitePage[];
  facts: string[];
  /** Runtime metadata (never written to TOML). */
  scope: PlaybookScope;
  path: string;
  baseDir: string;
  digest: string;
}

export type SiteSpec = Omit<SiteProfile, "scope" | "path" | "baseDir" | "digest" | "allowed_domains"> & {
  allowed_domains?: string[];
};

export interface Playbook {
  id: string;
  title: string;
  kind: PlaybookKind;
  status: PlaybookStatus;
  /** Hostnames used for auto-matching (inferred from start_url if omitted; never enforced as allowed_domains). */
  domains: string[];
  /** Explicit host allowlist enforced during navigation (opt-in security boundary). */
  allowed_domains: string[];
  start_url: string;
  mode: PlaybookMode;
  facts: string[];
  params: Record<string, string>;
  /** Human-readable step summaries (derived from `step_specs`). */
  steps: string[];
  /** Canonical structured steps (supports Layer 3 Fast-Path, `[person]` human gates, checkpoint/stop/branch). */
  step_specs: PlaybookStep[];
  stop_if: StopRule[];
  fallback?: PlaybookFallback;
  wait_ms?: number;
  /** Why a `workflow` playbook has no final checkpoint. Needed to approve one; its runs report `unconfirmed`. */
  no_checkpoint_reason?: string;
  output?: PlaybookOutput;
  viewport?: string;
  focus?: string[];
  skip?: string[];
  /** Runtime metadata (never written to TOML). */
  scope: PlaybookScope;
  path: string;
  baseDir: string;
  digest: string;
}

export interface PlaybookCheckRecord {
  id: string;
  digest: string;
  timestamp: string;
  results: Record<string, "PASS" | "FAIL" | "INCONCLUSIVE">;
}

export type PlaybookSpec = Omit<
  Playbook,
  "scope" | "path" | "baseDir" | "digest" | "allowed_domains" | "kind" | "step_specs" | "stop_if"
> & {
  allowed_domains?: string[];
  kind?: PlaybookKind;
  step_specs?: PlaybookStep[];
  stop_if?: StopRule[];
};

const VALID_ID = /^[a-z0-9][a-z0-9/_-]{0,80}$/i;
const VALID_SITE = /^[a-z0-9][a-z0-9_-]{0,60}$/i;
const PARAM_PLACEHOLDER = /\{([a-zA-Z0-9_-]+)\}/g;

function digestOf(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

export function validatePlaybookId(id: string): string {
  const clean = id.trim().replace(/^\/+|\/+$/g, "");
  const segments = clean.split("/");
  if (!VALID_ID.test(clean) || clean.includes("..") || segments.some((s) => !s || s === "_site")) {
    throw new PlaybookError(`Invalid playbook id "${id}". Use letters, numbers, "/", "-", or "_".`);
  }
  return clean;
}

export function validateSiteId(site: string): string {
  const clean = site.trim().replace(/^\/+|\/+$/g, "");
  if (!VALID_SITE.test(clean) || clean === "_site") {
    throw new PlaybookError(`Invalid site id "${site}". Use letters, numbers, "-", or "_".`);
  }
  return clean;
}

export function inferHostsFromUrls(urls: string[]): string[] {
  const hosts: string[] = [];
  for (const raw of urls) {
    if (!raw) continue;
    try {
      const u = new URL(raw);
      if ((u.protocol === "http:" || u.protocol === "https:") && u.host) {
        const host = u.host.toLowerCase();
        if (!hosts.includes(host)) hosts.push(host);
      }
    } catch {
      // Relative or parameterized URL
    }
  }
  return hosts;
}

/** Resolves a playbook/site URL: keeps schemed URLs as-is, and resolves relative paths against baseDir to file:// URLs. */
export function resolvePlaybookUrl(rawUrl: string, baseDir: string, options: { mustExist?: boolean } = {}): string {
  const raw = rawUrl.trim();
  if (!raw) return "";
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)) return raw;
  const hashIdx = raw.indexOf("#");
  const withoutHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const hash = hashIdx >= 0 ? raw.slice(hashIdx) : "";
  const queryIdx = withoutHash.indexOf("?");
  const local = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;
  const query = queryIdx >= 0 ? withoutHash.slice(queryIdx) : "";
  const file = resolve(baseDir, local);
  if (options.mustExist && !existsSync(file)) {
    throw new PlaybookError(`Playbook URL file not found: ${local}`);
  }
  return `${pathToFileURL(file).href}${query}${hash}`;
}

/** The hostname of an http(s) URL or of a `domains` entry, also when its port is still a `{param}`. */
function hostnameOf(value: string): string {
  const authority = value.replace(/^https?:\/\//i, "").split(/[/?#]/)[0] ?? "";
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  if (host.startsWith("[")) return host.slice(0, host.indexOf("]") + 1);
  return host.split(":").length > 2 ? host : (host.split(":")[0] ?? "");
}

/** A `file:` URL, a path (a URL with no scheme; see resolvePlaybookUrl) or an http(s) URL of a local address. */
function isLocalUrl(url: string): boolean {
  if (/^https?:/i.test(url)) return isLocalHostname(hostnameOf(url));
  if (url.startsWith("{")) return false; // Not known until the params are filled in.
  return /^file:|^[A-Za-z]:/i.test(url) || !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(url);
}

/** A local page belongs to the project that holds it, so a user-wide entry must not point at one. */
export function assertScopeAllowsLocations(scope: PlaybookScope, urls: string[], domains: string[]): void {
  if (scope !== "user") return;
  const local =
    urls.map((url) => url.trim()).find((url) => url && isLocalUrl(url)) ??
    domains.find((domain) => isLocalHostname(hostnameOf(domain.trim())));
  if (local) {
    throw new PlaybookError(
      `A local page (file://, a local path or a local address) cannot be saved with scope "user" (got "${local}"). Save it with scope "project".`,
    );
  }
}

/** Returns unique `{param}` keys referenced in a playbook's title, start_url, steps. */
export function requiredParams(
  pb: Pick<Playbook, "title" | "start_url" | "steps"> & { step_specs?: PlaybookStep[] },
): string[] {
  const keys = new Set<string>();
  const stepTexts = pb.step_specs?.length ? pb.step_specs.flatMap(stepParamTexts) : pb.steps;
  for (const text of [pb.start_url, pb.title, ...stepTexts]) {
    if (!text) continue;
    for (const match of text.matchAll(PARAM_PLACEHOLDER)) {
      if (match[1]) keys.add(match[1]);
    }
  }
  return [...keys];
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((v) => String(v).trim()).filter(Boolean);
}

function stringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
    else if (v && typeof v === "object" && "description" in v) {
      out[k] = String((v as { description: unknown }).description);
    }
  }
  return out;
}

function parsePages(value: unknown): SitePage[] {
  if (!Array.isArray(value)) return [];
  const pages: SitePage[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const url = typeof rec.url === "string" ? rec.url.trim() : "";
    if (!url) continue;
    const purpose = typeof rec.purpose === "string" ? rec.purpose.trim() : "";
    pages.push({ url, purpose });
  }
  return pages;
}

function parseLogin(value: unknown): SiteLogin | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const rec = value as Record<string, unknown>;
  const required = Boolean(rec.required);
  const url = typeof rec.url === "string" && rec.url.trim() ? rec.url.trim() : undefined;
  return { required, ...(url ? { url } : {}) };
}

export function parsePlaybookFile(
  filePath: string,
  root: string,
  scope: PlaybookScope,
  baseDir = process.cwd(),
): Playbook | null {
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = parseToml(raw) as Record<string, unknown>;
    const inferredId = relative(root, filePath)
      .replace(/\\/g, "/")
      .replace(/\.toml$/, "");
    const id = typeof parsed.id === "string" && parsed.id.trim() ? parsed.id.trim() : inferredId;
    const status: PlaybookStatus = parsed.status === "approved" ? "approved" : "draft";
    const mode: PlaybookMode = parsed.mode === "read_only" ? "read_only" : "normal";
    const start_url = typeof parsed.start_url === "string" ? parsed.start_url.trim() : "";
    const explicitDomains = stringArray(parsed.domains);
    const domains = explicitDomains.length ? explicitDomains : inferHostsFromUrls([start_url]);
    const allowed_domains = stringArray(parsed.allowed_domains);
    const focus = stringArray(parsed.focus);
    const skip = stringArray(parsed.skip);
    if (parsed.checks !== undefined) return null;
    const step_specs = parseSteps(parsed.steps);
    const stop_if = parseStopIf(parsed.stop_if);
    const fallback = parsed.fallback !== undefined ? parseFallback(parsed.fallback) : undefined;
    const wait_ms = parsed.wait_ms !== undefined ? parseWaitMs(parsed.wait_ms) : undefined;
    const output = parseOutput(parsed.output);
    const no_checkpoint_reason =
      typeof parsed.no_checkpoint_reason === "string" ? parsed.no_checkpoint_reason.trim() : "";
    return {
      id,
      title: typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : id,
      kind: parseKind(parsed.kind),
      status,
      domains,
      allowed_domains,
      start_url,
      mode,
      facts: stringArray(parsed.facts),
      params: stringMap(parsed.params),
      steps: step_specs.map(stepToSummary),
      step_specs,
      stop_if,
      ...(fallback ? { fallback } : {}),
      ...(wait_ms !== undefined ? { wait_ms } : {}),
      ...(no_checkpoint_reason ? { no_checkpoint_reason } : {}),
      ...(output ? { output } : {}),
      ...(typeof parsed.viewport === "string" && parsed.viewport.trim() ? { viewport: parsed.viewport.trim() } : {}),
      ...(focus.length ? { focus } : {}),
      ...(skip.length ? { skip } : {}),
      scope,
      path: filePath,
      baseDir,
      digest: digestOf(raw),
    };
  } catch {
    return null;
  }
}

export function parseSiteFile(
  filePath: string,
  siteName: string,
  scope: PlaybookScope,
  baseDir = process.cwd(),
): SiteProfile | null {
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = parseToml(raw) as Record<string, unknown>;
    const site = typeof parsed.site === "string" && parsed.site.trim() ? parsed.site.trim() : siteName;
    const status: PlaybookStatus = parsed.status === "approved" ? "approved" : "draft";
    const base_url = typeof parsed.base_url === "string" ? parsed.base_url.trim() : "";
    const pages = parsePages(parsed.pages);
    const explicitDomains = stringArray(parsed.domains);
    const domains = explicitDomains.length
      ? explicitDomains
      : inferHostsFromUrls([base_url, ...pages.map((p) => p.url)]);
    const allowed_domains = stringArray(parsed.allowed_domains);
    const focus = stringArray(parsed.focus);
    const skip = stringArray(parsed.skip);
    const login = parseLogin(parsed.login);
    return {
      site,
      title: typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : site,
      description: typeof parsed.description === "string" ? parsed.description.trim() : "",
      status,
      base_url,
      domains,
      allowed_domains,
      ...(typeof parsed.viewport === "string" && parsed.viewport.trim() ? { viewport: parsed.viewport.trim() } : {}),
      ...(focus.length ? { focus } : {}),
      ...(skip.length ? { skip } : {}),
      ...(login ? { login } : {}),
      pages,
      facts: stringArray(parsed.facts),
      scope,
      path: filePath,
      baseDir,
      digest: digestOf(raw),
    };
  } catch {
    return null;
  }
}

/** Substitutes `{param}` placeholders in text. Throws if required params are missing. */
export function fillParams(text: string, params: Record<string, string>): string {
  return text.replace(PARAM_PLACEHOLDER, (_match, key) => {
    if (!(key in params)) throw new Error(`Missing required playbook parameter: ${key}`);
    return params[key];
  });
}
