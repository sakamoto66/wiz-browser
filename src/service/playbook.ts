/**
 * `browser_playbook`: unified experience management
 * (Playbooks, Site Profiles, Site Memory, interactive recording, and 0.x `services/` migration).
 */

import type { Browser } from "../browser/index.ts";
import { CliExit, deps } from "../commands/context.ts";
import { PlaybookError } from "../core/errors.ts";
import { sleep } from "../core/format.ts";
import { gitState, Recorder, safeUrl } from "../core/metrics.ts";
import { browserUrl } from "../engines/chrome.ts";
import { engineFor } from "../engines/index.ts";
import { memoryUseEnabled, SiteMemory } from "../storage/memory.ts";
import { inferHostsFromUrls } from "../storage/playbook/format.ts";
import {
  approvePlaybook,
  approveSite,
  brokenPlaybooks,
  type DistillSummary,
  distillFromHistory,
  distillFromLog,
  listPlaybooks,
  listSites,
  loadPlaybook,
  loadSite,
  notFoundMessage,
  type Playbook,
  type PlaybookSpec,
  resolvePlaybookUrl,
  savePlaybook,
  saveSite,
  siteForPlaybook,
  sitesFor,
  validatePlaybookId,
  validateSiteId,
} from "../storage/playbook.ts";
import * as session from "../storage/session.ts";
import { runSummaries } from "./run-summary.ts";
import {
  defaultLog,
  isPersistentMode,
  registerInteractiveAbort,
  requireActiveSession,
  resolveEngine,
} from "./runtime.ts";
import type { PlaybookAction, PlaybookInput, PlaybookResult } from "./types.ts";

const DEFAULT_RECORD_MAX_MINUTES = 30;

interface ActiveRecording {
  id: string;
  log: string;
  title?: string;
  facts?: string[];
  checks?: string[];
  mode?: PlaybookInput["mode"];
  scope?: PlaybookInput["scope"];
  allowed_domains?: string[];
  viewport?: string;
  focus?: string[];
  skip?: string[];
  counts: Record<string, number>;
  stopRequested: boolean;
  done: Promise<void>;
}

interface PendingRecording {
  abort: () => Promise<void>;
  done: Promise<void>;
}

const activeRecordings = new Map<string, ActiveRecording>();
const pendingRecordings = new Map<string, PendingRecording>();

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
      status: pb.status,
      mode: pb.mode,
      domains: pb.domains,
      ...(pb.allowed_domains.length ? { allowed_domains: pb.allowed_domains } : {}),
      params: Object.keys(pb.params),
      checks: pb.checks.length,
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

function handleGet(input: PlaybookInput): PlaybookResult {
  if (!input.id) throw new CliExit('`id` is required for action="get".');
  if (input.kind === "site") {
    const site = loadSite(input.id);
    if (!site) throw new CliExit(notFoundMessage("Site profile", input.id));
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
  const pb = loadPlaybook(input.id);
  if (pb) {
    const parentSite = siteForPlaybook(pb);
    return {
      action: "get",
      playbook: pb,
      ...(parentSite ? { site: parentSite } : {}),
    };
  }
  if (!input.id.includes("/")) {
    try {
      const site = loadSite(input.id);
      if (site) {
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
    } catch (err) {
      if (!(err instanceof PlaybookError)) throw err;
    }
  }
  throw new CliExit(notFoundMessage("Playbook", input.id));
}

function applyPlaybookOverrides(spec: PlaybookSpec, input: PlaybookInput): PlaybookSpec {
  return {
    ...spec,
    ...(input.domains?.length ? { domains: input.domains } : {}),
    ...(input.allowed_domains?.length ? { allowed_domains: input.allowed_domains } : {}),
    ...(input.viewport ? { viewport: input.viewport } : {}),
    ...(input.focus?.length ? { focus: input.focus } : {}),
    ...(input.skip?.length ? { skip: input.skip } : {}),
  };
}

function handleSave(input: PlaybookInput): PlaybookResult {
  if (!input.id) throw new CliExit('`id` is required for action="save".');
  if (input.from_session && input.from_log) {
    throw new CliExit("Cannot combine `from_session` and `from_log`.");
  }
  const scope = input.scope ?? "project";

  if (input.kind === "site") {
    const siteId = validateSiteId(input.id);
    const baseUrl = input.base_url ?? input.start_url ?? input.url ?? "";
    const pages = input.pages ?? [];
    const domains = input.domains?.length ? input.domains : inferHostsFromUrls([baseUrl, ...pages.map((p) => p.url)]);
    const saved = saveSite(
      {
        site: siteId,
        title: input.title ?? siteId,
        description: input.description ?? "",
        status: "draft",
        base_url: baseUrl,
        domains,
        allowed_domains: input.allowed_domains ?? [],
        ...(input.viewport ? { viewport: input.viewport } : {}),
        ...(input.login ? { login: input.login } : {}),
        pages,
        facts: input.facts ?? [],
      },
      scope,
    );
    return {
      action: "save",
      site: saved,
      note: `Saved draft site profile "${saved.site}" to ${saved.path}. Review and approve it before automatic matching.`,
    };
  }

  const id = validatePlaybookId(input.id);
  if (input.from_log) {
    const { spec, summary } = distillFromLog({
      id,
      title: input.title,
      logPath: input.from_log,
      facts: input.facts,
      checks: input.checks,
      mode: input.mode,
    });
    const saved = savePlaybook(applyPlaybookOverrides(spec, input), scope);
    return {
      action: "save",
      playbook: saved,
      distill_summary: summary,
      note: `Saved draft playbook "${saved.id}" from ${summary.source} log (${saved.path}). Review and approve before normal reuse.`,
    };
  }

  const spec: PlaybookSpec = input.from_session
    ? (() => {
        const state = requireActiveSession(input.session);
        return distillFromHistory({
          id,
          title: input.title || state.plan?.goal || id,
          startUrl: input.start_url || state.start_url || state.page?.url || "",
          history: state.history ?? [],
          valueLabels: (state.plan?.values ?? []).map((v: { label: string }) => v.label),
          facts: input.facts ?? state.plan?.service?.facts ?? [],
          checks: input.checks ?? [],
          mode: input.mode ?? (state.read_only ? "read_only" : "normal"),
        });
      })()
    : (() => {
        const startUrl = input.start_url ?? input.url ?? "";
        const domains = input.domains?.length ? input.domains : inferHostsFromUrls([startUrl]);
        return {
          id,
          title: input.title ?? id,
          status: "draft" as const,
          domains,
          allowed_domains: input.allowed_domains ?? [],
          start_url: startUrl,
          mode: input.mode ?? ("normal" as const),
          facts: input.facts ?? [],
          params: input.params ?? {},
          steps: input.steps ?? [],
          checks: input.checks ?? [],
        };
      })();

  const saved = savePlaybook(applyPlaybookOverrides(spec, input), scope);
  return {
    action: "save",
    playbook: saved,
    note: `Saved draft playbook "${saved.id}" to ${saved.path}. Review and approve it before normal reuse.`,
  };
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
  // Before the profile is saved: it can change the key this url's memory is under.
  memory.dropLesson(url, lesson);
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
  return { action: "approve", site, note: `Added the lesson to the facts of site profile "${site.site}".` };
}

function handleApprove(input: PlaybookInput): PlaybookResult {
  if (input.lesson) return approveLesson(input);
  if (!input.id) throw new CliExit('`id` is required for action="approve".');
  if (input.kind === "site") {
    const approved = approveSite(input.id);
    return { action: "approve", site: approved, note: `Site profile "${approved.site}" is now approved.` };
  }
  const existingPb = loadPlaybook(input.id);
  if (existingPb) {
    const approved = approvePlaybook(input.id);
    return { action: "approve", playbook: approved, note: `Playbook "${approved.id}" is now approved.` };
  }
  if (!input.id.includes("/")) {
    try {
      const existingSite = loadSite(input.id);
      if (existingSite) {
        const approved = approveSite(input.id);
        return { action: "approve", site: approved, note: `Site profile "${approved.site}" is now approved.` };
      }
    } catch (err) {
      if (!(err instanceof PlaybookError)) throw err;
    }
  }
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

/** The browser's own engine connects, so a `local` browser is recorded as Chrome is. Every engine gives a Browser. */
async function attachRecorder(state: session.State): Promise<Browser> {
  const engine = engineFor(state.engine, state.browser ?? null);
  return (await engine.attach(state, null, null, undefined, undefined, undefined, false)) as Browser;
}

function prepareRecordingTarget(input: PlaybookInput): {
  id: string;
  chromeHost: "linux" | "windows";
  engine: string;
  resolvedUrl: string;
  targetUrl: string;
  log: string;
} {
  if (!input.id || !input.url) throw new CliExit('`id` and `url` are required for action="record".');
  const id = validatePlaybookId(input.id);
  const engine = resolveEngine({ chrome: input.chrome, headed: true, profile: input.profile ?? null });
  const chromeHost = engineFor(engine).windows ? "windows" : "linux";
  const rawUrl = input.url.trim();
  const resolvedUrl = resolvePlaybookUrl(rawUrl, process.cwd(), {
    mustExist: !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(rawUrl),
  });
  const targetUrl = browserUrl(resolvedUrl, chromeHost);
  const log = defaultLog(`record-${id.replace(/\//g, "-")}`);
  return { id, chromeHost, engine, resolvedUrl, targetUrl, log };
}

function distillRecordedOutput(
  id: string,
  log: string,
  counts: Record<string, number>,
  input: PlaybookInput,
  autoSave: boolean,
): { summary?: DistillSummary; saved?: Playbook } {
  const hasEvents = Object.values(counts).some((n) => n > 0);
  if (!hasEvents) return {};
  try {
    const { spec, summary } = distillFromLog({
      id,
      title: input.title,
      logPath: log,
      facts: input.facts,
      checks: input.checks,
      mode: input.mode,
    });
    const hasActivity = (counts.action ?? 0) + (counts.unsupported ?? 0) + (counts.tab ?? 0) > 0;
    const saved =
      autoSave && hasActivity ? savePlaybook(applyPlaybookOverrides(spec, input), input.scope ?? "project") : undefined;
    return { summary, saved };
  } catch {
    return {};
  }
}

async function handleRecord(input: PlaybookInput): Promise<PlaybookResult> {
  const { id, chromeHost, engine, resolvedUrl, targetUrl, log } = prepareRecordingTarget(input);
  const { startRecording } = await import("../record.ts");
  const maxMinutes = input.max_minutes && input.max_minutes > 0 ? input.max_minutes : DEFAULT_RECORD_MAX_MINUTES;
  const deadline = performance.now() + maxMinutes * 60_000;

  let stopSignal = false;
  const controller = new AbortController();
  const onStop = () => {
    stopSignal = true;
    controller.abort(new CliExit("Recording aborted by shutdown"));
  };
  const unregisterAbort = registerInteractiveAbort(onStop);
  process.on("SIGINT", onStop);
  process.on("SIGTERM", onStop);

  const recorder = new Recorder(log);
  let chromeState: session.State | null = null;
  let counts: Record<string, number> = {};
  try {
    chromeState = await deps.startChrome({
      headed: true,
      profile: input.profile ?? null,
      engine,
      signal: controller.signal,
    });
    if (stopSignal) throw new CliExit("Recording aborted by MCP shutdown");
    const browser = await attachRecorder(chromeState);
    try {
      recorder.event("record_start", {
        name: id,
        url: safeUrl(resolvedUrl) ?? resolvedUrl,
        scope: input.scope ?? "project",
        chrome: browser.version,
        chrome_host: chromeHost,
        session: input.profile ? "profile" : "new",
        git: gitState(),
        started_at: new Date().toISOString(),
      });
      const rec = await startRecording(browser, targetUrl, recorder);
      counts = await rec.wait(() => stopSignal || performance.now() >= deadline);
      recorder.event("record_end", { counts });
    } finally {
      await browser.close().catch(() => {});
    }
  } finally {
    unregisterAbort();
    process.off("SIGINT", onStop);
    process.off("SIGTERM", onStop);
    recorder.close();
    if (chromeState) await session.stopChrome(chromeState).catch(() => {});
  }

  const { summary, saved } = distillRecordedOutput(id, log, counts, input, Boolean(input.save));
  const warn = counts.unsupported ? "WARNING: recording contains unsupported operations (marked [person]). " : "";
  const note = saved
    ? `${warn}Saved draft playbook "${saved.id}" to ${saved.path} from recording (${log}).`
    : `${warn}Recording finished (${log}). Convert it into a draft playbook with browser_playbook(action: "save", id: "${id}", from_log: "${log}")`;

  return {
    action: "record",
    record_log: log,
    counts,
    ...(summary ? { distill_summary: summary } : {}),
    ...(saved ? { playbook: saved } : {}),
    note,
  };
}

async function handleRecordStart(input: PlaybookInput): Promise<PlaybookResult> {
  if (!isPersistentMode()) {
    throw new CliExit("`record_start` requires persistent MCP mode. Use action `record`.");
  }
  const { id, chromeHost, engine, resolvedUrl, targetUrl, log } = prepareRecordingTarget(input);
  if (activeRecordings.has(id) || pendingRecordings.has(id)) {
    throw new CliExit(`Recording already active for "${id}". Stop it with \`record_stop\` first.`);
  }
  const { startRecording } = await import("../record.ts");
  const maxMinutes = input.max_minutes && input.max_minutes > 0 ? input.max_minutes : DEFAULT_RECORD_MAX_MINUTES;
  const deadline = performance.now() + maxMinutes * 60_000;

  let aborted = false;
  const controller = new AbortController();
  let chromeState: session.State | null = null;
  let chromeStopPromise: Promise<void> | null = null;
  const stopChromeOnce = () => {
    if (!chromeState) return Promise.resolve();
    const target = chromeState;
    chromeStopPromise ??= session.stopChrome(target).catch(() => {});
    return chromeStopPromise;
  };
  let browser: Browser | null = null;
  let browserClosePromise: Promise<void> | null = null;
  const closeBrowserOnce = () => {
    if (!browser) return Promise.resolve();
    const target = browser;
    browserClosePromise ??= target.close().catch(() => {});
    return browserClosePromise;
  };
  let recorder: Recorder | null = null;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  pendingRecordings.set(id, {
    abort: async () => {
      aborted = true;
      controller.abort(new CliExit("Recording startup aborted by MCP shutdown"));
      await closeBrowserOnce();
      await stopChromeOnce();
    },
    done,
  });

  try {
    if (aborted) throw new CliExit("Recording startup aborted by MCP shutdown");
    recorder = new Recorder(log);
    chromeState = await deps.startChrome({
      headed: true,
      profile: input.profile ?? null,
      engine,
      signal: controller.signal,
    });
    if (aborted) throw new CliExit("Recording startup aborted by MCP shutdown");
    browser = await attachRecorder(chromeState);
    if (aborted) throw new CliExit("Recording startup aborted by MCP shutdown");
    recorder.event("record_start", {
      name: id,
      url: safeUrl(resolvedUrl) ?? resolvedUrl,
      scope: input.scope ?? "project",
      chrome: browser.version,
      chrome_host: chromeHost,
      session: input.profile ? "profile" : "new",
      git: gitState(),
      started_at: new Date().toISOString(),
    });
    const rec = await startRecording(browser, targetUrl, recorder);
    if (aborted) throw new CliExit("Recording startup aborted by MCP shutdown");
    const activeRecorder = recorder;
    const entry: ActiveRecording = {
      id,
      log,
      title: input.title,
      facts: input.facts,
      checks: input.checks,
      mode: input.mode,
      scope: input.scope,
      allowed_domains: input.allowed_domains,
      viewport: input.viewport,
      focus: input.focus,
      skip: input.skip,
      counts: rec.counts,
      stopRequested: false,
      done: Promise.resolve(),
    };
    entry.done = (async () => {
      try {
        await rec.wait(() => entry.stopRequested || performance.now() >= deadline);
        activeRecorder.event("record_end", { counts: entry.counts });
      } finally {
        await closeBrowserOnce();
        await stopChromeOnce();
        activeRecorder.close();
      }
    })();
    pendingRecordings.delete(id);
    activeRecordings.set(id, entry);
  } catch (error) {
    await closeBrowserOnce();
    recorder?.close();
    await stopChromeOnce();
    throw error;
  } finally {
    pendingRecordings.delete(id);
    resolveDone();
  }

  return {
    action: "record_start",
    record_log: log,
    note: `Recording started in Chrome (${log}). Ask the user to operate the browser, then call browser_playbook(action="record_stop", id="${id}").`,
  };
}

async function handleRecordStop(input: PlaybookInput): Promise<PlaybookResult> {
  if (!activeRecordings.size) {
    throw new CliExit("No active recording found. Start one with `record_start`.");
  }
  const id = input.id
    ? validatePlaybookId(input.id)
    : activeRecordings.size === 1
      ? ([...activeRecordings.keys()][0] as string)
      : (() => {
          throw new CliExit("Multiple recordings are active; specify `id` for `record_stop`.");
        })();
  const entry = activeRecordings.get(id);
  if (!entry) throw new CliExit(`No active recording found for "${id}".`);

  entry.stopRequested = true;
  await entry.done;
  activeRecordings.delete(id);

  const mergedInput: PlaybookInput = {
    ...input,
    id,
    title: input.title ?? entry.title,
    facts: input.facts ?? entry.facts,
    checks: input.checks ?? entry.checks,
    mode: input.mode ?? entry.mode,
    scope: input.scope ?? entry.scope,
    allowed_domains: input.allowed_domains ?? entry.allowed_domains,
    viewport: input.viewport ?? entry.viewport,
    focus: input.focus ?? entry.focus,
    skip: input.skip ?? entry.skip,
  };
  const autoSave = input.save !== false;
  const { summary, saved } = distillRecordedOutput(id, entry.log, entry.counts, mergedInput, autoSave);
  const warn = entry.counts.unsupported ? "WARNING: recording contains unsupported operations (marked [person]). " : "";
  const note = saved
    ? `${warn}Recording stopped and saved draft playbook "${saved.id}" (${saved.path}).`
    : `${warn}Recording stopped (${entry.log}).`;

  return {
    action: "record_stop",
    record_log: entry.log,
    counts: entry.counts,
    ...(summary ? { distill_summary: summary } : {}),
    ...(saved ? { playbook: saved } : {}),
    note,
  };
}

export async function stopAllActiveRecordings(): Promise<boolean> {
  const entries = [...activeRecordings.values()];
  activeRecordings.clear();
  const pending = [...pendingRecordings.values()];
  if (entries.length === 0 && pending.length === 0) return false;
  await Promise.allSettled([
    ...entries.map((entry) => {
      entry.stopRequested = true;
      return Promise.race([entry.done, sleep(1500)]);
    }),
    ...pending.map(async (p) => {
      await p.abort();
      await Promise.race([p.done, sleep(1500)]);
    }),
  ]);
  return true;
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

const PLAYBOOK_HANDLERS: Record<PlaybookAction, (input: PlaybookInput) => PlaybookResult | Promise<PlaybookResult>> = {
  list: handleList,
  get: handleGet,
  save: handleSave,
  approve: handleApprove,
  record: handleRecord,
  record_start: handleRecordStart,
  record_stop: handleRecordStop,
  memory: handleMemory,
  runs: handleRuns,
};

export async function executePlaybook(input: PlaybookInput): Promise<PlaybookResult> {
  const handler = PLAYBOOK_HANDLERS[input.action];
  if (!handler) throw new CliExit(`Unknown playbook action: ${input.action}`);
  return await handler(input);
}
