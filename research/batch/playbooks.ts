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
  parsePlaybookFile,
  parseSiteFile,
  type SiteSpec,
} from "../../src/storage/playbook/format.ts";
import { serializePlaybook, serializeSite } from "../../src/storage/playbook/serialize.ts";
import { loadConfig, renderTaskUrl } from "../webarena/config.ts";
import { SITES } from "../webarena/sites.ts";
import type { Job, PlaybooksArm } from "./types.ts";

export const DEFAULT_PLAYBOOKS_DIR = "research/playbooks";

/** Parses `--playbooks off|on|DIR`. Throws on invalid values or missing directories. */
export function parsePlaybooksArg(raw: string | undefined): PlaybooksArm {
  const value = raw ?? "off";
  if (value === "off") return { arm: "off" };
  if (value === "on") {
    const dir = resolve(DEFAULT_PLAYBOOKS_DIR);
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`--playbooks on requires ${DEFAULT_PLAYBOOKS_DIR}/ (run node research/train-playbooks.ts first)`);
    }
    return { arm: "dir", dir, tracked: true };
  }
  const dir = resolve(value);
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`--playbooks ${value} is not a directory (use off, on, or an existing directory)`);
  }
  return { arm: "dir", dir, tracked: false };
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
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
    ) {
      const rel = decodeURIComponent(parsed.pathname).replace(/^\/+/, "");
      if (rel.startsWith("tasks/fixtures/") || rel.startsWith("research/sites/")) return rel;
    }
  } catch {
    return null;
  }
  return null;
}

const hasPlaceholder = (url: string): boolean => SITES.some((site) => url.includes(site.placeholder));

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

function rewriteStartUrlForRun(
  rawUrl: string,
  existingDomains: string[],
  jobKind: string,
  base: string | undefined,
  webarenaConfig: ReturnType<typeof loadConfig>["config"] | null,
  root: string,
): { startUrl: string; domains: string[] } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { startUrl: "", domains: existingDomains };

  if (jobKind === "webarena" && hasPlaceholder(trimmed)) {
    const cfg = webarenaConfig ?? loadConfig(null).config;
    const rendered = renderTaskUrl(trimmed, cfg);
    const host = hostOfUrl(rendered);
    return { startUrl: rendered, domains: host ? [host] : existingDomains };
  }

  if (jobKind === "research" && !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)) {
    const rel = trimmed.replace(/^\/+/, "");
    if (base) {
      const rendered = `${base.replace(/\/$/, "")}/${rel}`;
      const host = hostOfUrl(rendered);
      return { startUrl: rendered, domains: host ? [host] : existingDomains };
    }
    return { startUrl: pathToFileURL(resolve(root, rel)).href, domains: [] };
  }

  return { startUrl: trimmed, domains: existingDomains };
}

export interface PreparePlaybooksContext {
  home: string;
  playbooks: PlaybooksArm;
  job: Job;
  base?: string;
  /** Override for WebArena config (mainly for tests). */
  webarenaConfig?: ReturnType<typeof loadConfig>["config"];
  root?: string;
}

/**
 * Copies playbooks from `playbooks.dir` into `join(home, "playbooks")` for one run.
 * - For `research` (`tasks/`) runs, copies only `research/<task>.toml`,
 *   rewriting relative `start_url` values to the run's dynamic `base` URL (or `file://` if none).
 * - For `webarena` runs, expands site placeholders (`__SHOPPING_ADMIN__`, etc.) in Playbooks and `_site.toml`
 *   using the active WebArena config.
 */
export function preparePlaybooks(ctx: PreparePlaybooksContext): number {
  if (ctx.playbooks.arm === "off") return 0;
  const root = ctx.root ?? process.cwd();
  const destRoot = join(ctx.home, "playbooks");
  let webarenaConfig = ctx.webarenaConfig ?? null;
  let copied = 0;

  for (const file of collectTomlFiles(ctx.playbooks.dir)) {
    if (file.rel.endsWith("_site.toml")) {
      if (ctx.job.kind === "research") continue;
      const target = join(destRoot, file.rel);
      mkdirSync(dirname(target), { recursive: true });
      const siteName = basename(dirname(file.full));
      const site = parseSiteFile(file.full, siteName, "user", ctx.playbooks.dir);
      const needsExpand =
        ctx.job.kind === "webarena" &&
        site &&
        (hasPlaceholder(site.base_url) || site.pages.some((p) => hasPlaceholder(p.url)));
      if (needsExpand && site) {
        if (!webarenaConfig) webarenaConfig = loadConfig(null).config;
        const baseUrl = renderTaskUrl(site.base_url, webarenaConfig);
        const pages = site.pages.map((p) => ({
          ...p,
          url: renderTaskUrl(p.url, webarenaConfig as NonNullable<typeof webarenaConfig>),
        }));
        const { scope: _scope, path: _path, baseDir: _baseDir, digest: _digest, ...siteRest } = site;
        const inferred = inferHostsFromUrls([baseUrl, ...pages.map((p) => p.url)]);
        const siteSpec: SiteSpec = {
          ...siteRest,
          base_url: baseUrl,
          pages,
          domains: inferred.length ? inferred : site.domains,
        };
        writeFileAtomic(target, serializeSite(siteSpec));
      } else {
        writeFileAtomic(target, readFileSync(file.full, "utf8"));
      }
      copied += 1;
      continue;
    }

    const pb = parsePlaybookFile(file.full, ctx.playbooks.dir, "user", ctx.playbooks.dir);
    if (!pb) continue;

    // Raw TOML domains (parsePlaybookFile infers domains when omitted; respect explicit ones for rewriting).
    let rawDomains: string[] = [];
    try {
      const parsed = parseToml(readFileSync(file.full, "utf8")) as Record<string, unknown>;
      if (Array.isArray(parsed.domains)) rawDomains = parsed.domains.map(String).filter(Boolean);
    } catch {
      rawDomains = pb.domains;
    }

    if (ctx.job.kind === "research" && pb.id !== `research/${ctx.job.task}`) {
      continue;
    }

    if (ctx.job.kind === "webarena" && hasPlaceholder(pb.start_url) && !webarenaConfig) {
      webarenaConfig = loadConfig(null).config;
    }

    const { startUrl, domains } = rewriteStartUrlForRun(
      pb.start_url,
      rawDomains.length ? rawDomains : pb.domains,
      ctx.job.kind,
      ctx.base,
      webarenaConfig,
      root,
    );

    const { scope: _scope, path: _path, baseDir: _baseDir, digest: _digest, ...rest } = pb;
    const spec: PlaybookSpec = {
      ...rest,
      domains,
      start_url: startUrl,
    };

    const target = join(destRoot, file.rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileAtomic(target, serializePlaybook(spec));
    copied += 1;
  }

  return copied;
}
