/**
 * `browser_playbook`: unified experience management
 * (Playbooks, Site Profiles, Site Memory, interactive recording, and 0.x `services/` migration).
 */

import { CliExit } from "../commands/context.ts";
import { PlaybookError } from "../core/errors.ts";
import { memoryUseEnabled, SiteMemory } from "../storage/memory.ts";
import { inferHostsFromUrls } from "../storage/playbook/format.ts";
import {
  approvePlaybook,
  approveSite,
  brokenPlaybooks,
  deletePlaybook,
  deleteSite,
  listPlaybooks,
  listSites,
  loadPlaybook,
  loadSite,
  notFoundMessage,
  resolvePlaybookUrl,
  saveSite,
  siteForPlaybook,
  sitesFor,
  validateSiteId,
} from "../storage/playbook.ts";
import { handleRunBatch } from "./playbook-batch.ts";
import { handleSave } from "./playbook-distill.ts";
import { handleRecord, handleRecordStart, handleRecordStop } from "./playbook-record.ts";
import { runSummaries } from "./run-summary.ts";
import type { PlaybookAction, PlaybookInput, PlaybookResult } from "./types.ts";

function handleList(): PlaybookResult {
  const memory = new SiteMemory(undefined, memoryUseEnabled());
  const allPlaybooks = listPlaybooks();
  const allSites = listSites();
  const broken = brokenPlaybooks();
  return {
    action: "list",
    sites: allSites.map((s) => ({
      site: s.site,
      title: s.title,
      status: s.status,
      base_url: s.base_url,
      domains: s.domains,
      ...(s.allowed_domains.length ? { allowed_domains: s.allowed_domains } : {}),
      ...(s.login?.required ? { login_required: true } : {}),
      playbooks: allPlaybooks.filter((p) => p.id.startsWith(`${s.site}/`)).map((p) => p.id),
      scope: s.scope,
    })),
    playbooks: allPlaybooks.map((pb) => ({
      id: pb.id,
      title: pb.title,
      kind: pb.kind,
      status: pb.status,
      mode: pb.mode,
      domains: pb.domains,
      ...(pb.allowed_domains.length ? { allowed_domains: pb.allowed_domains } : {}),
      params: Object.keys(pb.params),
      checkpoints: pb.step_specs.filter((s) => s.action === "checkpoint").length,
      // A run that ends `done` never returns facts, so the host has to see them while choosing the params.
      ...(pb.status === "approved" && pb.facts.length ? { facts: pb.facts } : {}),
      ...(pb.stop_if.length ? { stop_if: pb.stop_if } : {}),
      scope: pb.scope,
    })),
    memory: { hosts: memory.hosts() },
    ...(broken.length ? { broken_files: broken } : {}),
  };
}

function resolveSiteNote(site: ReturnType<typeof loadSite>): string | undefined {
  if (!site) return undefined;
  const resolvedUrls: string[] = [];
  if (site.base_url && !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(site.base_url)) {
    resolvedUrls.push(`base_url=${resolvePlaybookUrl(site.base_url, site.baseDir)}`);
  }
  for (const p of site.pages) {
    if (p.url && !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(p.url)) {
      resolvedUrls.push(`page=${resolvePlaybookUrl(p.url, site.baseDir)}`);
    }
  }
  return resolvedUrls.length ? `Resolved local URLs: ${resolvedUrls.join(", ")}` : undefined;
}

type SiteProfile = NonNullable<ReturnType<typeof loadSite>>;

function siteGetResult(site: SiteProfile): PlaybookResult {
  const sitePlaybooks = listPlaybooks()
    .filter((p) => p.id.startsWith(`${site.site}/`))
    .map((p) => p.id);
  return {
    action: "get",
    site,
    site_playbooks: sitePlaybooks,
    note: resolveSiteNote(site),
  };
}

/**
 * Runs `use` on the site profile for a bare id (no `/`), or returns undefined when there is none.
 * A broken profile file is not "not found": other errors are rethrown.
 */
function withBareSite<T>(id: string, use: (site: SiteProfile) => T): T | undefined {
  if (id.includes("/")) return undefined;
  try {
    const site = loadSite(id);
    return site ? use(site) : undefined;
  } catch (err) {
    if (!(err instanceof PlaybookError)) throw err;
    return undefined;
  }
}

/** Whether the call names a site profile. Without `target_type`, a bare id may be either. */
function wantsSite(input: PlaybookInput): boolean {
  return input.target_type === "site" || input.kind === "site";
}

/** The site profile a bare id may mean, unless the call asked for a playbook. */
function bareSiteUnlessPlaybook<T>(input: PlaybookInput, id: string, use: (site: SiteProfile) => T): T | undefined {
  return input.target_type === "playbook" ? undefined : withBareSite(id, use);
}

function handleGet(input: PlaybookInput): PlaybookResult {
  if (!input.id) throw new CliExit('`id` is required for action="get".');
  if (wantsSite(input)) {
    const site = loadSite(input.id);
    if (!site) throw new CliExit(notFoundMessage("Site profile", input.id));
    return siteGetResult(site);
  }
  const pb = loadPlaybook(input.id);
  if (pb) {
    const parentSite = siteForPlaybook(pb);
    return {
      action: "get",
      playbook: pb,
      ...(parentSite ? { site: parentSite } : {}),
    };
  }
  const siteResult = bareSiteUnlessPlaybook(input, input.id, siteGetResult);
  if (siteResult) return siteResult;
  throw new CliExit(notFoundMessage("Playbook", input.id));
}

/** The candidate lesson `url` and `lesson` name; an error when there is none. */
function findCandidate(memory: SiteMemory, input: PlaybookInput): { url: string; lesson: string } {
  const url = input.url ?? input.start_url;
  const lesson = input.lesson?.replace(/\s+/g, " ").trim();
  if (!url || !lesson) throw new CliExit("`url` and `lesson` are required for a candidate lesson.");
  if (!memory.candidates(url).includes(lesson)) throw new CliExit(`No candidate lesson for ${url}: "${lesson}"`);
  return { url, lesson };
}

/** A site id from the address, for a profile that does not exist yet. */
function siteIdFor(url: URL): string {
  const name = url.protocol === "file:" ? (url.pathname.split("/").pop() ?? "") : url.host;
  return validateSiteId(
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "site",
  );
}

/** Makes a candidate lesson a fact of the url's site profile, creating an approved profile when there is none. */
function approveLesson(input: PlaybookInput): PlaybookResult {
  const memory = new SiteMemory();
  const { url, lesson } = findCandidate(memory, input);
  const found = sitesFor(url);
  const approved = found.find((s) => s.status === "approved");
  // Approving one line must not approve the rest of a draft that no one has read.
  if (!approved && found[0]) {
    throw new CliExit(`Site profile "${found[0].site}" is a draft. Review and approve it, then approve the lesson.`);
  }
  const parsed = new URL(url);
  const id = approved?.site ?? siteIdFor(parsed);
  if (!approved && loadSite(id)) throw new CliExit(`Site profile "${id}" exists for another address.`);
  const base = parsed.protocol === "file:" ? `file://${parsed.pathname}` : `${parsed.origin}/`;
  const site = saveSite(
    approved
      ? { ...approved, facts: [...new Set([...approved.facts, lesson])] }
      : {
          site: id,
          title: id,
          description: "",
          status: "approved",
          base_url: base,
          domains: inferHostsFromUrls([base]),
          pages: [],
          facts: [lesson],
        },
    approved?.scope ?? input.scope ?? "project",
  );
  // Only once it is saved: a refused approval must leave the lesson to approve again.
  memory.dropLesson(url, lesson);
  return { action: "approve", site, note: `Added the lesson to the facts of site profile "${site.site}".` };
}

function handleApprove(input: PlaybookInput): PlaybookResult {
  if (input.lesson) return approveLesson(input);
  if (!input.id) throw new CliExit('`id` is required for action="approve".');
  if (wantsSite(input)) {
    const approved = approveSite(input.id);
    return { action: "approve", site: approved, note: `Site profile "${approved.site}" is now approved.` };
  }
  const existingPb = loadPlaybook(input.id);
  if (existingPb) {
    const approved = approvePlaybook(input.id);
    return { action: "approve", playbook: approved, note: `Playbook "${approved.id}" is now approved.` };
  }
  const id = input.id;
  const approved = bareSiteUnlessPlaybook(input, id, () => approveSite(id));
  if (approved) return { action: "approve", site: approved, note: `Site profile "${approved.site}" is now approved.` };
  throw new CliExit(notFoundMessage("Playbook", input.id));
}

function handleMemory(input: PlaybookInput): PlaybookResult {
  const memory = new SiteMemory(undefined, memoryUseEnabled());
  if (input.clear && input.lesson) {
    const { url, lesson } = findCandidate(memory, input);
    memory.dropLesson(url, lesson);
    return { action: "memory", memory: { removed: 1 }, note: `Rejected the candidate lesson: "${lesson}"` };
  }
  const url = input.url ?? input.start_url;
  if (input.lesson && url && !input.clear) {
    // A lesson drawn after the session closed (see review.ts): a candidate like any other.
    const kept = memory.recordLesson(url, input.lesson);
    return {
      action: "memory",
      memory: {},
      note: kept
        ? 'Kept as a candidate, not used until approved: action="approve" with the same url and lesson.'
        : "Not kept: it is already a candidate, too long, or looks like personal data.",
    };
  }
  if (input.clear) {
    const removed = memory.forget(input.host ?? null);
    return {
      action: "memory",
      memory: { removed },
      note: input.host
        ? `Cleared site memory for ${input.host} (${removed} file).`
        : `Cleared all site memory (${removed} files).`,
    };
  }
  if (input.host) return { action: "memory", memory: { host: input.host, lines: memory.describe(input.host) } };
  return { action: "memory", memory: { hosts: memory.hosts() } };
}

function handleRuns(input: PlaybookInput): PlaybookResult {
  const key = input.id || input.host;
  if (!key) throw new CliExit('action="runs" needs `id` (a playbook) or `host`.');
  const runs = runSummaries(key);
  return {
    action: "runs",
    runs,
    ...(runs.length
      ? {}
      : { note: `No run log matches "${key}". Old run folders are removed (WIZ_BROWSER_RUNS_KEEP_DAYS).` }),
  };
}

function handleDelete(input: PlaybookInput): PlaybookResult {
  if (!input.id) throw new CliExit('`id` is required for action="delete".');
  if (wantsSite(input)) {
    if (!deleteSite(input.id)) throw new CliExit(notFoundMessage("Site profile", input.id));
    return { action: "delete", deleted: input.id, note: `Deleted site profile "${input.id}".` };
  }
  if (deletePlaybook(input.id)) {
    return { action: "delete", deleted: input.id, note: `Deleted playbook "${input.id}".` };
  }
  const removedSite = bareSiteUnlessPlaybook(input, input.id, (s) => deleteSite(s.site));
  if (removedSite) {
    return { action: "delete", deleted: input.id, note: `Deleted site profile "${input.id}".` };
  }
  throw new CliExit(notFoundMessage("Playbook", input.id));
}

const PLAYBOOK_HANDLERS: Record<PlaybookAction, (input: PlaybookInput) => PlaybookResult | Promise<PlaybookResult>> = {
  list: handleList,
  get: handleGet,
  save: handleSave,
  approve: handleApprove,
  delete: handleDelete,
  record: handleRecord,
  record_start: handleRecordStart,
  record_stop: handleRecordStop,
  memory: handleMemory,
  runs: handleRuns,
  run_batch: handleRunBatch,
};

export async function executePlaybook(input: PlaybookInput): Promise<PlaybookResult> {
  const handler = PLAYBOOK_HANDLERS[input.action];
  if (!handler) throw new CliExit(`Unknown playbook action: ${input.action}`);
  return await handler(input);
}
