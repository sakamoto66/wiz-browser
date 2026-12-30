/** Phase 2 Playbook arm helpers: option parsing, hashing, isolated copying, and runtime URL rewriting. */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parse as parseToml } from "smol-toml";
import { writeFileAtomic } from "../../src/core/fs.ts";
import {
  inferHostsFromUrls,
  type PlaybookSpec,
  type PlaybookStep,
  parsePlaybookFile,
  parseSiteFile,
  type SiteSpec,
} from "../../src/storage/playbook/format.ts";
import { serializePlaybook, serializeSite } from "../../src/storage/playbook/serialize.ts";
import { loadConfig, renderTaskUrl, type WebArenaConfig } from "../webarena/config.ts";
import { SITES } from "../webarena/sites.ts";
import type { Job, PlaybooksArm } from "./types.ts";

export const DEFAULT_PLAYBOOKS_DIR = "research/playbooks";

/** Parses `--playbooks off|on|DIR`. Throws on invalid values, empty strings, or missing directories. */
export function parsePlaybooksArg(raw: string | undefined): PlaybooksArm {
  if (raw === undefined) return { arm: "off" };
  const value = raw.trim();
  if (!value) {
    throw new Error("--playbooks requires off, on, or an existing directory");
  }
  if (value === "off") return { arm: "off" };
  const trackedDir = resolve(DEFAULT_PLAYBOOKS_DIR);
  if (value === "on") {
    if (!statSync(trackedDir, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`--playbooks on requires ${DEFAULT_PLAYBOOKS_DIR}/ (run node research/train-playbooks.ts first)`);
    }
    return { arm: "dir", dir: trackedDir, tracked: true };
  }
  const dir = resolve(value);
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`--playbooks ${value} is not a directory (use off, on, or an existing directory)`);
  }
  return { arm: "dir", dir, tracked: dir === trackedDir };
}

/** Label recorded in `results.jsonl`'s `playbooks` field. */
export function playbooksLabel(arm: PlaybooksArm): string {
  if (arm.arm === "off") return "off";
  return arm.tracked ? DEFAULT_PLAYBOOKS_DIR : arm.dir;
}

/** True when `cleanCommit()` must check `research/playbooks/`. */
export function playbooksTracked(arm: PlaybooksArm): boolean {
  return arm.arm === "dir" && arm.tracked;
}

/** Collects all `.toml` files under `root` sorted by POSIX relative path. */
function collectTomlFiles(root: string): { rel: string; full: string }[] {
  if (!existsSync(root)) return [];
  const found: { rel: string; full: string }[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".toml")) {
        found.push({ rel: relative(root, full).split(sep).join("/"), full });
      }
    }
  };
  walk(root);
  return found.sort((a, b) => a.rel.localeCompare(b.rel));
}

/** Deterministic SHA-256 content hash over all `.toml` files in a playbooks directory. */
export function computePlaybooksHash(dir: string): string {
  const hash = createHash("sha256");
  for (const file of collectTomlFiles(dir)) {
    hash.update(file.rel);
    hash.update("\0");
    hash.update(readFileSync(file.full));
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** Normalizes a task/playbook URL to a repo-relative path when it points inside `root` or localhost fixture server. */
export function normalizeLocalRelativePath(rawUrl: string, root = process.cwd()): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const noQuery = trimmed.split("?")[0]?.split("#")[0] ?? "";
  if (!noQuery) return null;
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(noQuery)) {
    return noQuery.replace(/^\/+/, "");
  }
  try {
    const parsed = new URL(noQuery);
    if (parsed.protocol === "file:") {
      const prefix = pathToFileURL(`${resolve(root)}${sep}`).href;
      if (parsed.href.startsWith(prefix)) return decodeURIComponent(parsed.href.slice(prefix.length));
      return null;
    }
    if (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]")
    ) {
      const rel = decodeURIComponent(parsed.pathname).replace(/^\/+/, "");
      if (rel.startsWith("tasks/fixtures/") || rel.startsWith("research/sites/")) return rel;
    }
  } catch {
    return null;
  }
  return null;
}

const hasPlaceholder = (value: string): boolean => SITES.some((site) => value.includes(site.placeholder));

function hostOfUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.host) {
      return parsed.host.toLowerCase();
    }
  } catch {
    // Ignore non-URL values.
  }
  return null;
}

function expandDomainList(domains: string[], cfg: WebArenaConfig | null): string[] {
  const out: string[] = [];
  for (const entry of domains) {
    const raw = entry.trim();
    if (!raw) continue;
    const expanded = cfg && hasPlaceholder(raw) ? (hostOfUrl(renderTaskUrl(raw, cfg)) ?? raw) : raw;
    if (!out.includes(expanded)) out.push(expanded);
  }
  return out;
}

function rewriteUrlValue(
  rawUrl: string,
  jobKind: string,
  base: string | undefined,
  cfg: WebArenaConfig | null,
  root: string,
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  if (jobKind === "webarena" && hasPlaceholder(trimmed) && cfg) {
    return renderTaskUrl(trimmed, cfg);
  }
  if (jobKind === "research") {
    const rel = normalizeLocalRelativePath(trimmed, root);
    if (rel) {
      const suffixMatch = trimmed.match(/([?#].*)$/);
      const suffix = suffixMatch ? suffixMatch[1] : "";
      if (base) return `${base.replace(/\/$/, "")}/${rel}${suffix}`;
      return `${pathToFileURL(resolve(root, rel)).href}${suffix}`;
    }
  }
  return trimmed;
}

function rewriteStepSpecs(
  steps: PlaybookStep[],
  jobKind: string,
  base: string | undefined,
  cfg: WebArenaConfig | null,
  root: string,
): PlaybookStep[] {
  return steps.map((step) => {
    if (step.action !== "goto" || !step.value) return step;
    const rewritten = rewriteUrlValue(step.value, jobKind, base, cfg, root);
    return rewritten === step.value ? step : { ...step, value: rewritten };
  });
}

function rewriteStartUrlForRun(
  rawUrl: string,
  existingDomains: string[],
  jobKind: string,
  base: string | undefined,
  cfg: WebArenaConfig | null,
  root: string,
): { startUrl: string; domains: string[] } {
  const trimmed = rawUrl.trim();
  const expandedExisting = expandDomainList(existingDomains, cfg);
  if (!trimmed) return { startUrl: "", domains: expandedExisting };

  const rendered = rewriteUrlValue(trimmed, jobKind, base, cfg, root);
  if (jobKind === "webarena" && hasPlaceholder(trimmed)) {
    const host = hostOfUrl(rendered);
    const domains = host && !expandedExisting.includes(host) ? [host, ...expandedExisting] : expandedExisting;
    return { startUrl: rendered, domains };
  }

  if (jobKind === "research" && normalizeLocalRelativePath(trimmed, root) !== null) {
    const host = hostOfUrl(rendered);
    return { startUrl: rendered, domains: host ? [host] : [] };
  }

  return { startUrl: rendered, domains: expandedExisting };
}

export interface PreparePlaybooksContext {
  home: string;
  playbooks: PlaybooksArm;
  job: Job;
  base?: string;
  /** Explicit WebArena config path (from task env `WEBARENA_CONFIG`). */
  webarenaConfigPath?: string | null;
  /** Override for WebArena config (mainly for tests). */
  webarenaConfig?: WebArenaConfig;
  root?: string;
}

/**
 * Copies playbooks from `playbooks.dir` into `join(home, "playbooks")` for one run.
 * - For `research` (`tasks/`) runs, copies only `research/<task>.toml`,
 *   rewriting local fixture `start_url` / `goto` values to the run's dynamic `base` URL (or `file://`).
 * - For `webarena` runs, excludes `research/*` Playbooks and expands site placeholders (`__SHOPPING_ADMIN__`, etc.)
 *   in Playbooks (`start_url`, `domains`, `allowed_domains`, `goto` steps) and `_site.toml` (`base_url`, `pages`, `login.url`).
 */
export function preparePlaybooks(ctx: PreparePlaybooksContext): number {
  if (ctx.playbooks.arm === "off") return 0;
  const root = ctx.root ?? process.cwd();
  const destRoot = join(ctx.home, "playbooks");
  let webarenaConfig: WebArenaConfig | null = ctx.webarenaConfig ?? null;
  const ensureConfig = () => {
    if (!webarenaConfig) webarenaConfig = loadConfig(ctx.webarenaConfigPath ?? null).config;
    return webarenaConfig;
  };
  let copied = 0;

  for (const file of collectTomlFiles(ctx.playbooks.dir)) {
    if (basename(file.rel) === "_site.toml") {
      if (ctx.job.kind === "research") continue;
      const target = join(destRoot, file.rel);
      mkdirSync(dirname(target), { recursive: true });
      const siteName = basename(dirname(file.full));
      const site = parseSiteFile(file.full, siteName, "user", ctx.playbooks.dir);
      const needsExpand =
        ctx.job.kind === "webarena" &&
        site &&
        (hasPlaceholder(site.base_url) ||
          site.pages.some((p) => hasPlaceholder(p.url)) ||
          Boolean(site.login?.url && hasPlaceholder(site.login.url)) ||
          site.domains.some(hasPlaceholder) ||
          site.allowed_domains.some(hasPlaceholder));
      if (needsExpand && site) {
        const cfg = ensureConfig();
        const baseUrl = renderTaskUrl(site.base_url, cfg);
        const pages = site.pages.map((p) => ({ ...p, url: renderTaskUrl(p.url, cfg) }));
        const login = site.login
          ? { ...site.login, ...(site.login.url ? { url: renderTaskUrl(site.login.url, cfg) } : {}) }
          : undefined;
        const { scope: _scope, path: _path, baseDir: _baseDir, digest: _digest, ...siteRest } = site;
        const inferred = inferHostsFromUrls([baseUrl, ...pages.map((p) => p.url)]);
        const expandedDomains = expandDomainList(site.domains, cfg);
        const domains = [...new Set([...inferred, ...expandedDomains])];
        const siteSpec: SiteSpec = {
          ...siteRest,
          base_url: baseUrl,
          pages,
          ...(login ? { login } : {}),
          domains,
          allowed_domains: expandDomainList(site.allowed_domains, cfg),
        };
        writeFileAtomic(target, serializeSite(siteSpec));
      } else {
        writeFileAtomic(target, readFileSync(file.full, "utf8"));
      }
      copied += 1;
      continue;
    }

    const pb = parsePlaybookFile(file.full, ctx.playbooks.dir, "user", ctx.playbooks.dir);
    if (!pb) {
      // Preserve unreadable files in scope so `brokenPlaybooks()` surfaces them rather than silently dropping.
      const inferredId = file.rel.replace(/\.toml$/, "");
      if (ctx.job.kind === "research" && inferredId !== `research/${ctx.job.task}`) continue;
      if (ctx.job.kind === "webarena" && inferredId.startsWith("research/")) continue;
      const target = join(destRoot, file.rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileAtomic(target, readFileSync(file.full, "utf8"));
      copied += 1;
      continue;
    }

    if (ctx.job.kind === "research" && pb.id !== `research/${ctx.job.task}`) continue;
    if (ctx.job.kind === "webarena" && pb.id.startsWith("research/")) continue;

    // Raw TOML domains (parsePlaybookFile infers domains when omitted; respect explicit ones for rewriting).
    let rawDomains: string[] = [];
    try {
      const parsed = parseToml(readFileSync(file.full, "utf8")) as Record<string, unknown>;
      if (Array.isArray(parsed.domains)) rawDomains = parsed.domains.map(String).filter(Boolean);
    } catch {
      rawDomains = pb.domains;
    }

    const needsWebArenaCfg =
      ctx.job.kind === "webarena" &&
      (hasPlaceholder(pb.start_url) ||
        rawDomains.some(hasPlaceholder) ||
        pb.allowed_domains.some(hasPlaceholder) ||
        pb.step_specs.some((s) => s.action === "goto" && Boolean(s.value && hasPlaceholder(s.value))));
    const cfg = needsWebArenaCfg ? ensureConfig() : webarenaConfig;

    const { startUrl, domains } = rewriteStartUrlForRun(
      pb.start_url,
      rawDomains.length ? rawDomains : pb.domains,
      ctx.job.kind,
      ctx.base,
      cfg,
      root,
    );

    const { scope: _scope, path: _path, baseDir: _baseDir, digest: _digest, ...rest } = pb;
    const spec: PlaybookSpec = {
      ...rest,
      domains,
      allowed_domains: expandDomainList(pb.allowed_domains, cfg),
      start_url: startUrl,
      step_specs: rewriteStepSpecs(pb.step_specs, ctx.job.kind, ctx.base, cfg, root),
    };

    const target = join(destRoot, file.rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileAtomic(target, serializePlaybook(spec));
    copied += 1;
  }

  return copied;
}
