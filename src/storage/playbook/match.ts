/** Which approved playbooks and site profiles apply to a URL and goal. */

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { listPlaybooks, listSites } from "./files.ts";
import { type Playbook, requiredParams, resolvePlaybookUrl, type SiteProfile } from "./format.ts";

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
  // URL leaves the default port out; a rule may spell it.
  const names = (d: string) => [d.toLowerCase(), d.toLowerCase().replace(/:(?:443|80)$/, "")];
  if (targetHost && domains.some((d) => names(d).includes(targetHost))) return true;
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
