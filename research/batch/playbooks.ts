/** Phase 2 Playbook arm helpers: option parsing, hashing, isolated copying, and runtime URL rewriting. */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { parse as parseToml } from "smol-toml";
import { writeFileAtomic } from "../../src/core/fs.ts";
import { type PlaybookSpec, parsePlaybookFile, parseSiteFile } from "../../src/storage/playbook/format.ts";
import { serializePlaybook, serializeSite } from "../../src/storage/playbook/serialize.ts";
import type { RunSite } from "../tasks.ts";
import { loadConfig, type WebArenaConfig } from "../webarena/config.ts";
import { SITES } from "../webarena/sites.ts";
import {
  expandDomainList,
  hasPlaceholder,
  rewriteSite,
  rewriteStartUrlForRun,
  rewriteStepSpecs,
  type UrlRewrite,
} from "./playbook-urls.ts";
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

/**
 * The files one run is given. A `tasks/` run gets the folder of its task's site, as a user of that site would have;
 * the product cannot tell the fixtures' sites apart, because they share one local address. Versions of one task have
 * the same title, and a user has only one of them, so the task's own Playbook replaces the others.
 */
function filesForRun(ctx: PreparePlaybooksContext): { rel: string; full: string }[] {
  const folderOf = (file: { rel: string }) => file.rel.split("/")[0];
  const root = ctx.playbooks.arm === "dir" ? ctx.playbooks.dir : "";
  const files = collectTomlFiles(root);
  if (ctx.job.kind === "webarena") {
    return files.filter((file) => folderOf(file) === "webarena" || SITES.some((site) => site.id === folderOf(file)));
  }
  const site = ctx.site?.id;
  if (!site) throw new Error(`${ctx.job.task} has no SITE, so its playbooks cannot be chosen`);
  const ofSite = files.filter((file) => folderOf(file) === site);
  const titleOf = (file: { full: string }) => parsePlaybookFile(file.full, root, "user")?.title;
  const own = ofSite.find((file) => file.rel === `${site}/${ctx.job.task}.toml`);
  const ownTitle = own && titleOf(own);
  if (!ownTitle) return ofSite;
  return ofSite.filter((file) => file === own || basename(file.rel) === "_site.toml" || titleOf(file) !== ownTitle);
}

export interface PreparePlaybooksContext {
  home: string;
  playbooks: PlaybooksArm;
  job: Job;
  /** Which site a `tasks/` run is on (`TaskSource.site`). */
  site?: RunSite;
  base?: string;
  /** Explicit WebArena config path (from task env `WEBARENA_CONFIG`). */
  webarenaConfigPath?: string | null;
  /** Override for WebArena config (mainly for tests). */
  webarenaConfig?: WebArenaConfig;
  root?: string;
}

/**
 * Copies playbooks from `playbooks.dir` into `join(home, "playbooks")` for one run.
 * - `tasks/` runs get their site's folder, with fixture URLs rewritten to the run's `base` (or `file://`).
 * - WebArena runs get the WebArena sites' folders, with placeholders (`__SHOPPING_ADMIN__`, etc.) expanded.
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
  const rewrite = (cfg: WebArenaConfig | null): UrlRewrite => ({
    kind: ctx.job.kind,
    base: ctx.base,
    cfg,
    root,
    taskStartUrl: ctx.site?.startUrl,
  });
  let copied = 0;

  for (const file of filesForRun(ctx)) {
    if (basename(file.rel) === "_site.toml") {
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
      if (site && (needsExpand || ctx.job.kind === "research")) {
        writeFileAtomic(target, serializeSite(rewriteSite(site, rewrite(needsExpand ? ensureConfig() : null))));
      } else {
        writeFileAtomic(target, readFileSync(file.full, "utf8"));
      }
      copied += 1;
      continue;
    }

    const pb = parsePlaybookFile(file.full, ctx.playbooks.dir, "user", ctx.playbooks.dir);
    if (!pb) {
      // Preserve unreadable files in scope so `brokenPlaybooks()` surfaces them rather than silently dropping.
      const target = join(destRoot, file.rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileAtomic(target, readFileSync(file.full, "utf8"));
      copied += 1;
      continue;
    }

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
      rewrite(cfg),
    );

    const { scope: _scope, path: _path, baseDir: _baseDir, digest: _digest, ...rest } = pb;
    const spec: PlaybookSpec = {
      ...rest,
      domains,
      allowed_domains: expandDomainList(pb.allowed_domains, cfg),
      start_url: startUrl,
      step_specs: rewriteStepSpecs(pb.step_specs, rewrite(cfg)),
    };

    const target = join(destRoot, file.rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileAtomic(target, serializePlaybook(spec));
    copied += 1;
  }

  return copied;
}
