/** Turns the URLs and domains saved in Playbooks and Site Profiles into those of one run. */

import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  inferHostsFromUrls,
  type PlaybookStep,
  type SiteProfile,
  type SiteSpec,
} from "../../src/storage/playbook/format.ts";
import { renderTaskUrl, type WebArenaConfig } from "../webarena/config.ts";
import { SITES } from "../webarena/sites.ts";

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

export const hasPlaceholder = (value: string): boolean => SITES.some((site) => value.includes(site.placeholder));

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

export function expandDomainList(domains: string[], cfg: WebArenaConfig | null): string[] {
  const out: string[] = [];
  for (const entry of domains) {
    const raw = entry.trim();
    if (!raw) continue;
    const expanded = cfg && hasPlaceholder(raw) ? (hostOfUrl(renderTaskUrl(raw, cfg)) ?? raw) : raw;
    if (!out.includes(expanded)) out.push(expanded);
  }
  return out;
}

/** How the URLs saved in a Playbook or Site Profile become those of one run. */
export interface UrlRewrite {
  kind: string;
  base: string | undefined;
  cfg: WebArenaConfig | null;
  root: string;
  /** The task's start URL. Its query picks the version of the fixture site this run sees. */
  taskStartUrl?: string;
}

const urlSuffix = (url: string): string => url.match(/([?#].*)$/)?.[1] ?? "";

function rewriteUrlValue(rawUrl: string, to: UrlRewrite): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  if (to.kind === "webarena" && hasPlaceholder(trimmed) && to.cfg) return renderTaskUrl(trimmed, to.cfg);
  if (to.kind === "research") {
    const rel = normalizeLocalRelativePath(trimmed, to.root);
    if (rel) {
      // Saving drops the query, and a Playbook learnt on one version must not open that version in a run on another.
      const task = to.taskStartUrl;
      const suffix = urlSuffix(task && normalizeLocalRelativePath(task, to.root) === rel ? task : trimmed);
      if (to.base) return `${to.base.replace(/\/$/, "")}/${rel}${suffix}`;
      return `${pathToFileURL(resolve(to.root, rel)).href}${suffix}`;
    }
  }
  return trimmed;
}

export function rewriteStepSpecs(steps: PlaybookStep[], to: UrlRewrite): PlaybookStep[] {
  return steps.map((step) => {
    if (step.action !== "goto" || !step.value) return step;
    const rewritten = rewriteUrlValue(step.value, to);
    return rewritten === step.value ? step : { ...step, value: rewritten };
  });
}

export function rewriteStartUrlForRun(
  rawUrl: string,
  existingDomains: string[],
  to: UrlRewrite,
): { startUrl: string; domains: string[] } {
  const trimmed = rawUrl.trim();
  const expandedExisting = expandDomainList(existingDomains, to.cfg);
  if (!trimmed) return { startUrl: "", domains: expandedExisting };
  const rendered = rewriteUrlValue(trimmed, to);

  if (to.kind === "webarena" && hasPlaceholder(trimmed)) {
    const host = hostOfUrl(rendered);
    const domains = host && !expandedExisting.includes(host) ? [host, ...expandedExisting] : expandedExisting;
    return { startUrl: rendered, domains };
  }

  if (to.kind === "research" && normalizeLocalRelativePath(trimmed, to.root) !== null) {
    const host = hostOfUrl(rendered);
    return { startUrl: rendered, domains: host ? [host] : [] };
  }

  return { startUrl: rendered, domains: expandedExisting };
}

export function rewriteSite(site: SiteProfile, to: UrlRewrite): SiteSpec {
  const { scope: _scope, path: _path, baseDir: _baseDir, digest: _digest, ...rest } = site;
  const baseUrl = rewriteUrlValue(site.base_url, to);
  const pages = site.pages.map((p) => ({ ...p, url: rewriteUrlValue(p.url, to) }));
  const login = site.login
    ? { ...site.login, ...(site.login.url ? { url: rewriteUrlValue(site.login.url, to) } : {}) }
    : undefined;
  const inferred = inferHostsFromUrls([baseUrl, ...pages.map((p) => p.url)]);
  return {
    ...rest,
    base_url: baseUrl,
    pages,
    ...(login ? { login } : {}),
    domains: [...new Set([...inferred, ...expandDomainList(site.domains, to.cfg)])],
    allowed_domains: expandDomainList(site.allowed_domains, to.cfg),
  };
}
