/** Where playbooks and site profiles live, and reading them. */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { parse as parseToml } from "smol-toml";
import { home, projectRoot, projectWriteRoot } from "../../core/workspace.ts";
import {
  type Playbook,
  type PlaybookScope,
  parsePlaybookFile,
  parseSiteFile,
  parseSteps,
  type SiteProfile,
  validatePlaybookId,
  validateSiteId,
} from "./format.ts";
import { assertIdMatchesPath, parseFallback, parseMode, parseViewportText, parseWaitMs } from "./validate.ts";

export interface PlaybooksRoot {
  dir: string;
  baseDir: string;
  scope: PlaybookScope;
}

function projectPlaybooksReadDir(cwd = process.cwd()): PlaybooksRoot | null {
  const root = projectRoot(cwd);
  return root ? { dir: join(root, "playbooks"), baseDir: dirname(root), scope: "project" } : null;
}

export function projectPlaybooksWriteDir(cwd = process.cwd()): PlaybooksRoot {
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

/**
 * Why the text of a file cannot be used, or null. The first line only: what follows quotes the file. `id` is what the
 * path says: a playbook's id, or a site's.
 */
export function tomlError(text: string, key: "id" | "site", id: string): string | null {
  try {
    const parsed = parseToml(text) as Record<string, unknown>;
    assertIdMatchesPath(key, parsed[key], id);
    parseViewportText(parsed.viewport);
    if (key === "site") return null;
    parseMode(parsed.mode);
    if (parsed.checks !== undefined) return '`checks` was removed: use an `action = "checkpoint"` step';
    parseSteps(parsed.steps);
    if (parsed.fallback !== undefined) parseFallback(parsed.fallback);
    if (parsed.wait_ms !== undefined) parseWaitMs(parsed.wait_ms);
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
      const path = relative(dir, file).replace(/\\/g, "/");
      const isSite = path.endsWith("/_site.toml");
      const id = path.replace(isSite ? /\/_site\.toml$/ : /\.toml$/, "");
      const reason = tomlError(readFileSync(file, "utf8"), isSite ? "site" : "id", id);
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
