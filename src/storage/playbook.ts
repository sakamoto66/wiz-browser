/**
 * Unified lightweight Playbook & Site Profile storage (Layer 2 of wiz-browser experience).
 *
 * Stores site-level profiles (`<site>/_site.toml`) and reusable workflows (`<id>.toml`) in TOML:
 *   - Project-shared (Git): `<project>/.wiz-browser/playbooks/`
 *   - Personal (user):      `~/.wiz-browser/playbooks/`
 * Project files win over user files with the same id.
 * Safety rule preserved: `status = "draft"` playbooks/sites never run automatically until explicitly approved.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import { PlaybookError } from "../core/errors.ts";
import { writeFileAtomic } from "../core/fs.ts";
import { home, projectRoot, projectWriteRoot } from "../core/workspace.ts";
import { type DistillSummary, distillFromHistory, distillFromLog } from "./playbook/distill.ts";
import {
  assertScopeAllowsLocations,
  fillParams,
  type Playbook,
  type PlaybookFallback,
  type PlaybookKind,
  type PlaybookMode,
  type PlaybookOutput,
  type PlaybookScope,
  type PlaybookSpec,
  type PlaybookStepInput,
  parseFallback,
  parsePlaybookFile,
  parseSiteFile,
  parseSteps,
  parseStopIf,
  parseWaitMs,
  requiredParams,
  resolvePlaybookUrl,
  type SiteLogin,
  type SitePage,
  type SiteProfile,
  type SiteSpec,
  type StopRule,
  type StopRuleInput,
  stepToSummary,
  validatePlaybookId,
  validatePlaybookRules,
  validateSiteId,
} from "./playbook/format.ts";
import { loadCheckRecord, removeCheckRecord, saveCheckRecord } from "./playbook/records.ts";
import { serializePlaybook, serializeSite } from "./playbook/serialize.ts";
import { requireFinalCheckpoint } from "./playbook/validate.ts";

export {
  type DistillSummary,
  distillFromHistory,
  distillFromLog,
  fillParams,
  loadCheckRecord,
  type Playbook,
  type PlaybookFallback,
  type PlaybookKind,
  type PlaybookMode,
  type PlaybookOutput,
  type PlaybookScope,
  type PlaybookSpec,
  type PlaybookStepInput,
  parseFallback,
  parseSteps,
  parseStopIf,
  parseWaitMs,
  requiredParams,
  resolvePlaybookUrl,
  type SiteLogin,
  type SitePage,
  type SiteProfile,
  type SiteSpec,
  type StopRule,
  type StopRuleInput,
  saveCheckRecord,
  stepToSummary,
  validatePlaybookId,
  validatePlaybookRules,
  validateSiteId,
};

interface PlaybooksRoot {
  dir: string;
  baseDir: string;
  scope: PlaybookScope;
}

function projectPlaybooksReadDir(cwd = process.cwd()): PlaybooksRoot | null {
  const root = projectRoot(cwd);
  return root ? { dir: join(root, "playbooks"), baseDir: dirname(root), scope: "project" } : null;
}

function projectPlaybooksWriteDir(cwd = process.cwd()): PlaybooksRoot {
  const root = projectWriteRoot(cwd);
  return { dir: join(root, "playbooks"), baseDir: dirname(root), scope: "project" };
}

export function userPlaybooksDir(): string {
  return join(home(), "playbooks");
}

function readRoots(cwd = process.cwd()): PlaybooksRoot[] {
  const roots: PlaybooksRoot[] = [{ dir: userPlaybooksDir(), baseDir: home(), scope: "user" }];
  const project = projectPlaybooksReadDir(cwd);
  if (project) roots.push(project);
  return roots;
}

function collectTomlFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  const results: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".toml") && entry.name !== "_site.toml") {
        results.push(full);
      }
    }
  };
  walk(root);
  return results.sort();
}

/** Loads all playbooks (project overrides user on duplicate id; excludes `_site.toml`). */
export function listPlaybooks(cwd = process.cwd()): Playbook[] {
  const byId = new Map<string, Playbook>();
  for (const { dir, baseDir, scope } of readRoots(cwd)) {
    for (const file of collectTomlFiles(dir)) {
      const pb = parsePlaybookFile(file, dir, scope, baseDir);
      if (pb) byId.set(pb.id, pb);
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Why a file cannot be used, or null. The first line only: what follows quotes the file. */
function tomlError(file: string): string | null {
  try {
    const parsed = parseToml(readFileSync(file, "utf8")) as Record<string, unknown>;
    if (parsed.checks !== undefined) return '`checks` was removed: use an `action = "checkpoint"` step';
    parseSteps(parsed.steps);
    return null;
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).split("\n")[0];
    const line = (error as { line?: unknown }).line;
    return typeof line === "number" ? `line ${line}: ${reason}` : reason;
  }
}

/** The playbooks and site profiles that are left out because they cannot be read, as `path (why)`. */
export function brokenPlaybooks(cwd = process.cwd()): string[] {
  return readRoots(cwd).flatMap(({ dir }) => {
    if (!existsSync(dir)) return [];
    const sites = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(dir, entry.name, "_site.toml"))
      .filter((file) => existsSync(file));
    return [...collectTomlFiles(dir), ...sites].flatMap((file) => {
      const reason = tomlError(file);
      return reason ? [`${file} (${reason})`] : [];
    });
  });
}

/** For a playbook or profile that was asked for and not found: it may be one of the unreadable files. */
export function notFoundMessage(what: string, id: string): string {
  const broken = brokenPlaybooks();
  const unread = broken.length ? `. These files could not be read: ${broken.join("; ")}` : "";
  return `${what} not found: ${id}${unread}`;
}

export function loadPlaybook(id: string, cwd = process.cwd()): Playbook | null {
  const clean = validatePlaybookId(id);
  return listPlaybooks(cwd).find((pb) => pb.id === clean) ?? null;
}

/** Loads all site profiles (`<site>/_site.toml`; project overrides user on duplicate site id). */
export function listSites(cwd = process.cwd()): SiteProfile[] {
  const bySite = new Map<string, SiteProfile>();
  for (const { dir, baseDir, scope } of readRoots(cwd)) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = join(dir, entry.name, "_site.toml");
      if (!existsSync(file)) continue;
      const site = parseSiteFile(file, entry.name, scope, baseDir);
      if (site) bySite.set(site.site, site);
    }
  }
  return [...bySite.values()].sort((a, b) => a.site.localeCompare(b.site));
}

export function loadSite(site: string, cwd = process.cwd()): SiteProfile | null {
  const clean = validateSiteId(site);
  return listSites(cwd).find((s) => s.site === clean) ?? null;
}

/** Returns the site profile for a `<site>/<name>` playbook, if one exists. */
export function siteForPlaybook(pb: Pick<Playbook, "id">, cwd = process.cwd()): SiteProfile | null {
  if (!pb.id.includes("/")) return null;
  const siteId = pb.id.split("/")[0];
  if (!siteId) return null;
  return listSites(cwd).find((s) => s.site === siteId) ?? null;
}

function normalizeLocalFilePath(rawUrl: string, baseDir: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const resolved = resolvePlaybookUrl(trimmed, baseDir);
    const parsed = new URL(resolved);
    if (parsed.protocol !== "file:") return null;
    return resolve(fileURLToPath(parsed));
  } catch {
    return null;
  }
}

function parseTargetUrl(
  url: string | null | undefined,
  cwd: string,
): { targetHost: string; targetFile: string | null } {
  if (!url) return { targetHost: "", targetFile: null };
  const raw = url.trim();
  if (!raw) return { targetHost: "", targetFile: null };
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return { targetHost: parsed.host.toLowerCase(), targetFile: null };
    }
    if (parsed.protocol === "file:") {
      return { targetHost: "", targetFile: resolve(fileURLToPath(parsed)) };
    }
  } catch {
    // Possibly relative local path
  }
  return { targetHost: "", targetFile: normalizeLocalFilePath(raw, cwd) };
}

function entryMatchesTarget(
  domains: string[],
  urls: string[],
  baseDir: string,
  targetHost: string,
  targetFile: string | null,
): boolean {
  if (targetHost && domains.some((d) => d.toLowerCase() === targetHost)) return true;
  if (targetFile) {
    for (const u of urls) {
      if (normalizeLocalFilePath(u, baseDir) === targetFile) return true;
    }
  }
  return false;
}

/** The approved playbooks for this url. */
export function playbooksFor(url: string, cwd = process.cwd()): Playbook[] {
  const { targetHost, targetFile } = parseTargetUrl(url, cwd);
  if (!targetHost && !targetFile) return [];
  return listPlaybooks(cwd).filter(
    (pb) =>
      pb.status === "approved" && entryMatchesTarget(pb.domains, [pb.start_url], pb.baseDir, targetHost, targetFile),
  );
}

/** Every site profile for this url, drafts included. */
export function sitesFor(url: string, cwd = process.cwd()): SiteProfile[] {
  const { targetHost, targetFile } = parseTargetUrl(url, cwd);
  if (!targetHost && !targetFile) return [];
  return listSites(cwd).filter((s) =>
    entryMatchesTarget(s.domains, [s.base_url, ...s.pages.map((p) => p.url)], s.baseDir, targetHost, targetFile),
  );
}

/**
 * Finds approved site profiles and playbooks matching a URL (HTTP host or local `file://` path).
 * - `allowedDomains` comes ONLY from explicit `allowed_domains` (never inferred from `domains`).
 * - When `providedParams` is supplied, playbooks with missing required `{param}` placeholders are skipped for `matched`.
 */
export function matchPlaybooks(
  url: string | null | undefined,
  goal?: string,
  cwd = process.cwd(),
  providedParams?: Record<string, string>,
): {
  matched: Playbook | null;
  matchedSite: SiteProfile | null;
  domainFacts: string[];
  allowedDomains: string[];
  viewport?: string;
} {
  const { targetHost, targetFile } = parseTargetUrl(url, cwd);
  const approvedSites = listSites(cwd).filter((s) => s.status === "approved");
  const forSites =
    targetHost || targetFile
      ? approvedSites.filter((s) =>
          entryMatchesTarget(s.domains, [s.base_url, ...s.pages.map((p) => p.url)], s.baseDir, targetHost, targetFile),
        )
      : [];
  const matchedSiteIds = new Set(forSites.map((s) => s.site));

  const approvedPlaybooks = listPlaybooks(cwd).filter((pb) => pb.status === "approved");
  const forPlaybooks =
    targetHost || targetFile
      ? approvedPlaybooks.filter(
          (pb) =>
            entryMatchesTarget(pb.domains, [pb.start_url], pb.baseDir, targetHost, targetFile) ||
            (pb.id.includes("/") && matchedSiteIds.has(pb.id.split("/")[0])),
        )
      : [];

  const domainFacts = [...new Set([...forSites.flatMap((s) => s.facts), ...forPlaybooks.flatMap((pb) => pb.facts)])];
  const allowedDomains = [
    ...new Set([...forSites.flatMap((s) => s.allowed_domains), ...forPlaybooks.flatMap((pb) => pb.allowed_domains)]),
  ];
  const matchedSite = forSites[0] ?? null;
  const viewport = forSites.find((s) => s.viewport)?.viewport;

  const candidates =
    providedParams !== undefined
      ? forPlaybooks.filter((pb) => requiredParams(pb).every((k) => k in providedParams))
      : forPlaybooks;

  if (!candidates.length) {
    return { matched: null, matchedSite, domainFacts, allowedDomains, ...(viewport ? { viewport } : {}) };
  }
  if (!goal) {
    return {
      matched: candidates.length === 1 ? candidates[0] : null,
      matchedSite,
      domainFacts,
      allowedDomains,
      ...(viewport ? { viewport } : {}),
    };
  }

  const tokens = goal
    .toLowerCase()
    .split(/[^a-z0-9\u3040-\u30ff\u4e00-\u9fff]+/i)
    .filter((t) => t.length >= 2);
  let best: { pb: Playbook; score: number } | null = null;
  for (const pb of candidates) {
    const hay = `${pb.id} ${pb.title} ${pb.steps.join(" ")}`.toLowerCase();
    const hits = tokens.filter((t) => hay.includes(t)).length;
    const score = tokens.length ? hits / tokens.length : 0;
    if (score >= 0.35 && (!best || score > best.score)) best = { pb, score };
  }
  return {
    matched: best?.pb ?? null,
    matchedSite,
    domainFacts,
    allowedDomains,
    ...(viewport ? { viewport } : {}),
  };
}

/** Saves a playbook (always starting as `draft` unless explicitly approving an existing draft). */
export function savePlaybook(spec: PlaybookSpec, scope: PlaybookScope = "project", cwd = process.cwd()): Playbook {
  const id = validatePlaybookId(spec.id);
  const stepSpecs = spec.step_specs?.length ? spec.step_specs : parseSteps(spec.steps);
  validatePlaybookRules({
    stop_if: spec.stop_if,
    steps: stepSpecs,
    kind: spec.kind,
    wait_ms: spec.wait_ms,
    fallback: spec.fallback,
  });
  assertScopeAllowsLocations(scope, [spec.start_url], spec.domains);
  const root =
    scope === "project" ? projectPlaybooksWriteDir(cwd) : { dir: userPlaybooksDir(), baseDir: home(), scope };
  const filePath = join(root.dir, `${id}.toml`);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileAtomic(filePath, serializePlaybook({ ...spec, id, step_specs: stepSpecs }));
  return parsePlaybookFile(filePath, root.dir, scope, root.baseDir) as Playbook;
}

/** Saves a site profile (`<site>/_site.toml`). */
export function saveSite(spec: SiteSpec, scope: PlaybookScope = "project", cwd = process.cwd()): SiteProfile {
  const site = validateSiteId(spec.site);
  assertScopeAllowsLocations(scope, [spec.base_url, ...spec.pages.map((page) => page.url)], spec.domains);
  const root =
    scope === "project" ? projectPlaybooksWriteDir(cwd) : { dir: userPlaybooksDir(), baseDir: home(), scope };
  const filePath = join(root.dir, site, "_site.toml");
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileAtomic(filePath, serializeSite({ ...spec, site }));
  return parseSiteFile(filePath, site, scope, root.baseDir) as SiteProfile;
}

/** Transitions an existing playbook's status from `draft` to `approved` (only after user confirmation). */
export function approvePlaybook(id: string, cwd = process.cwd()): Playbook {
  const pb = loadPlaybook(id, cwd);
  if (!pb) throw new PlaybookError(`Playbook not found: ${id}`);
  requireFinalCheckpoint(pb);
  return savePlaybook(
    {
      id: pb.id,
      title: pb.title,
      kind: pb.kind,
      status: "approved",
      domains: pb.domains,
      allowed_domains: pb.allowed_domains,
      start_url: pb.start_url,
      mode: pb.mode,
      facts: pb.facts,
      params: pb.params,
      steps: pb.steps,
      step_specs: pb.step_specs,
      stop_if: pb.stop_if,
      ...(pb.fallback ? { fallback: pb.fallback } : {}),
      ...(pb.wait_ms !== undefined ? { wait_ms: pb.wait_ms } : {}),
      ...(pb.no_checkpoint_reason ? { no_checkpoint_reason: pb.no_checkpoint_reason } : {}),
      ...(pb.output ? { output: pb.output } : {}),
      ...(pb.viewport ? { viewport: pb.viewport } : {}),
      ...(pb.focus ? { focus: pb.focus } : {}),
      ...(pb.skip ? { skip: pb.skip } : {}),
    },
    pb.scope,
    cwd,
  );
}

/** Transitions an existing site profile's status from `draft` to `approved`. */
export function approveSite(site: string, cwd = process.cwd()): SiteProfile {
  const existing = loadSite(site, cwd);
  if (!existing) throw new PlaybookError(`Site profile not found: ${site}`);
  return saveSite(
    {
      site: existing.site,
      title: existing.title,
      description: existing.description,
      status: "approved",
      base_url: existing.base_url,
      domains: existing.domains,
      allowed_domains: existing.allowed_domains,
      ...(existing.viewport ? { viewport: existing.viewport } : {}),
      ...(existing.focus ? { focus: existing.focus } : {}),
      ...(existing.skip ? { skip: existing.skip } : {}),
      ...(existing.login ? { login: existing.login } : {}),
      pages: existing.pages,
      facts: existing.facts,
    },
    existing.scope,
    cwd,
  );
}

/** Deletes a saved playbook file (and its check record if present). Returns true when removed. */
export function deletePlaybook(id: string, cwd = process.cwd()): boolean {
  const pb = loadPlaybook(id, cwd);
  if (!pb) return false;
  rmSync(pb.path, { force: true });
  removeCheckRecord(pb);
  return true;
}

/** Deletes a saved site profile (`<site>/_site.toml`). Returns true when removed. */
export function deleteSite(site: string, cwd = process.cwd()): boolean {
  const existing = loadSite(site, cwd);
  if (!existing) return false;
  rmSync(existing.path, { force: true });
  return true;
}
