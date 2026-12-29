/** Session creation, engine capability validation, and in-place plan updates for `executeDo`. */

import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import * as agent from "../agent/index.ts";
import { resolveViewport, type ViewChoice } from "../browser/index.ts";
import { parseViewport } from "../browser/viewport.ts";
import { parseExpectation } from "../check/index.ts";
import { CliExit, deps, type Hooks } from "../commands/context.ts";
import { pageEvent, Recorder, safeUrl } from "../core/metrics.ts";
import type { Plan, Value } from "../core/types.ts";
import { engineFor } from "../engines/index.ts";
import * as authStore from "../storage/auth.ts";
import { memoryEnabled, memoryUseEnabled, SiteMemory } from "../storage/memory.ts";
import { fillParams, type Playbook, resolvePlaybookUrl, type SiteProfile } from "../storage/playbook.ts";
import { autoPrune } from "../storage/runs.ts";
import * as session from "../storage/session.ts";
import {
  attachDriver,
  defaultLog,
  detachPersistentDriver,
  forgetAllPagesClosed,
  harPathForLog,
  registerPendingOpening,
  resolveEngine,
  validateUploadPath,
} from "./runtime.ts";
import type { DoInput, SessionMode } from "./types.ts";

const DEFAULT_MAX_ATTEMPTS = 3;
const NO_FILES = "`files` needs a browser on this machine: a remote browser cannot read your files";
const HUMAN_DONE_MSG = "The user completed the manual step in the browser. Continue from the current page.";

const valuesFromRecord = (record?: Record<string, string>): Value[] =>
  record ? Object.entries(record).map(([label, value]) => ({ label, value: String(value) })) : [];

const mergeValues = (existing: Value[], incoming: Value[]): Value[] => [
  ...new Map([...existing, ...incoming].map((v) => [v.label, v])).values(),
];

function validateChecks(checks: string[]): string[] {
  return checks.map((raw) => {
    const trimmed = raw.trim();
    if (trimmed.toLowerCase().startsWith("visual:")) {
      if (!trimmed.slice("visual:".length).trim()) throw new CliExit(`Empty visual check: "${raw}"`);
      return trimmed;
    }
    parseExpectation(trimmed);
    return trimmed;
  });
}

function buildView(input: DoInput): ViewChoice | null {
  const view: ViewChoice = {};
  if (input.focus?.length) view.focus = input.focus;
  if (input.skip?.length) view.skip = input.skip;
  if (input.read?.length && !input.read.includes("none")) view.read = input.read;
  return Object.keys(view).length ? view : null;
}

function resolveSessionSpec(input: DoInput, matchedPb: Playbook | null, domainFacts: string[]) {
  let startUrl = input.url?.trim() || "";
  let goal = input.goal?.trim() || "";
  let values = valuesFromRecord(input.values);
  const facts = [...domainFacts];
  const notes: string[] = [];
  let mode: SessionMode = input.mode ?? "normal";

  if (matchedPb) {
    const params = input.params ?? {};
    if (!startUrl && matchedPb.start_url) {
      startUrl = resolvePlaybookUrl(fillParams(matchedPb.start_url, params), matchedPb.baseDir, { mustExist: true });
    }
    if (!goal) goal = fillParams(matchedPb.title, params);
    const paramValues: Value[] = Object.entries(params).map(([k, v]) => ({ label: k, value: v }));
    values = mergeValues(paramValues, values);
    for (const f of matchedPb.facts) {
      if (!facts.includes(f)) facts.push(f);
    }
    for (const s of matchedPb.steps) {
      const step = fillParams(s, params).trim();
      if (step && !notes.includes(step)) notes.push(step);
    }
    if (matchedPb.mode === "read_only" && !input.mode) mode = "read_only";
  }

  if (startUrl && !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(startUrl)) {
    startUrl = resolvePlaybookUrl(startUrl, process.cwd(), { mustExist: true });
  }
  if (!startUrl) {
    throw new CliExit("`url` is required when starting a new session (or specify a playbook with `start_url`).");
  }
  if (!goal) throw new CliExit("`goal` is required (or specify a playbook).");
  const checks = input.checks?.length ? validateChecks(input.checks) : undefined;
  return { startUrl, goal, values, facts, notes, mode, checks };
}

function assertEngineCapabilities(input: DoInput, engine: string, effectiveAllowed: string[]): void {
  const engineDef = engineFor(engine);
  if (input.files && Object.keys(input.files).length > 0 && !engineDef.capabilities.files) {
    throw new CliExit(NO_FILES);
  }
  if (input.download_dir && !engineDef.capabilities.downloads) {
    throw new CliExit("`download_dir` needs a browser on this machine, or `remote_tmp_dir` in the remote definition");
  }
  if (effectiveAllowed.length > 0 && !engineDef.capabilities.allowedDomains) {
    throw new CliExit(`Browser ${engineDef.label} does not support allowed_domains enforcement.`);
  }
}

export async function openNewSession(
  sid: string,
  input: DoInput,
  hooks: Hooks,
  matchedPb: Playbook | null,
  matchedSite: SiteProfile | null,
  domainFacts: string[],
  allowedDomains: string[],
  playbookViewport?: string,
  signal?: AbortSignal,
): Promise<session.State> {
  if (input.auth && input.profile) throw new CliExit("Cannot use both `auth` and `profile` on the same session.");
  const { startUrl, goal, values, facts, notes, mode, checks } = resolveSessionSpec(input, matchedPb, domainFacts);
  const engine = resolveEngine({
    browser: input.browser,
    headed: Boolean(input.headed),
    profile: input.profile ?? null,
  });
  const rawHar = typeof input.har === "string" ? input.har.trim() || undefined : (input.har ?? undefined);
  const requestedHar = rawHar !== undefined ? rawHar : process.env.WIZ_BROWSER_HAR === "1" ? true : undefined;
  const effectiveAllowed = [...new Set([...(input.allow_domains ?? []), ...allowedDomains])];
  assertEngineCapabilities(input, engine, effectiveAllowed);

  if (!process.env.TYPESAFE_API_KEY?.trim()) {
    throw new CliExit(
      "TYPESAFE_API_KEY is not set. Export TYPESAFE_API_KEY in your shell profile and restart your coding agent.",
    );
  }

  const rawViewport = playbookViewport ?? matchedPb?.viewport ?? matchedSite?.viewport;
  const viewport = rawViewport ? parseViewport(rawViewport, "playbook.viewport") : resolveViewport();
  forgetAllPagesClosed(sid);

  let chromeState: session.State | null = null;
  let chromeStopPromise: Promise<void> | null = null;
  const stopChromeOnce = () => {
    if (!chromeState) return Promise.resolve();
    const target = chromeState;
    chromeStopPromise ??= session.stopChrome(target).catch(() => {});
    return chromeStopPromise;
  };
  let release: (() => Promise<void>) | undefined;

  const pending = registerPendingOpening(sid, signal, async () => {
    await detachPersistentDriver(sid).catch(() => {});
    await stopChromeOnce();
  });
  const throwIfAborted = () => {
    if (!pending.signal.aborted) return;
    throw pending.signal.reason instanceof Error
      ? pending.signal.reason
      : new CliExit("Session startup aborted by MCP shutdown");
  };

  try {
    throwIfAborted();
    chromeState = await deps.startChrome({
      headed: Boolean(input.headed),
      profile: input.profile ?? null,
      engine,
      viewport,
      signal: pending.signal,
    });
    throwIfAborted();
    const preAuthState = hooks.beforeStart ? await hooks.beforeStart(chromeState, sid) : undefined;
    throwIfAborted();

    const log = hooks.log ?? defaultLog(hooks.task ?? matchedPb?.id.replace(/\//g, "-") ?? matchedSite?.site ?? "do");
    autoPrune();
    const screenshots = input.screenshots ?? process.env.WIZ_BROWSER_SCREENSHOTS === "1";

    const harPath = !requestedHar
      ? null
      : resolve(typeof requestedHar === "string" ? requestedHar : harPathForLog(log));
    if (harPath) mkdirSync(dirname(harPath), { recursive: true, mode: 0o700 });
    const files = valuesFromRecord(input.files).map((f) => ({ label: f.label, value: validateUploadPath(f.value) }));
    const serviceDesc = matchedSite?.description || matchedPb?.title || matchedSite?.site || "";

    const plan: Plan = {
      goal,
      values,
      ...(files.length ? { files } : {}),
      notes,
      ...(input.note ? { instructions: [input.note] } : {}),
      attempt: 1,
      ...(facts.length ? { service: { description: serviceDesc, facts } } : {}),
      ...(checks?.length ? { checks } : {}),
    };

    const viewInput: DoInput = matchedPb
      ? {
          ...input,
          focus: input.focus?.length ? input.focus : matchedPb.focus,
          skip: input.skip?.length ? input.skip : matchedPb.skip,
        }
      : input;

    const state: session.State = {
      ...chromeState,
      engine,
      log,
      task: hooks.task ?? null,
      meta: hooks.meta ?? null,
      har: harPath ? { path: harPath, skipStatic: Boolean(hooks.harSkipStatic) } : null,
      screenshots,
      start_url: startUrl,
      playbook: matchedPb?.id ?? null,
      site: matchedSite?.site ?? null,
      plan,
      view: buildView(viewInput),
      history: [],
      decisions: 0,
      ran: false,
      checks_passed: false,
      max_attempts: DEFAULT_MAX_ATTEMPTS,
      max_actions: input.max_actions ?? agent.Budget.MAX_ACTIONS,
      max_decisions: agent.Budget.MAX_DECISIONS,
      download_dir: input.download_dir ? resolve(input.download_dir) : null,
      allowed_domains: effectiveAllowed.length ? effectiveAllowed : null,
      read_only: mode === "read_only" ? { allow: input.allow_controls ?? [] } : null,
      page: null,
    };

    const restoreState = input.auth ? authStore.load(input.auth).state : (preAuthState ?? null);
    const attached = await attachDriver(state, restoreState ? null : startUrl, state.view, sid);
    release = attached.release;
    throwIfAborted();
    if (restoreState) {
      await attached.driver.restore(restoreState, startUrl);
      throwIfAborted();
    }
    state.page = await attached.driver.observe();
    throwIfAborted();
    const recorder = new Recorder(state.log);
    try {
      recorder.event("run_start", {
        goal: plan.goal,
        url: safeUrl(startUrl),
        task: state.task,
        playbook: state.playbook,
        mode,
      });
      recorder.event("page", pageEvent(state.page, 1));
      await agent.checkPage(attached.driver, recorder, "start", 1, state.page.url);
      throwIfAborted();
      if (state.screenshots) {
        await agent.captureScreenshot(attached.driver, recorder, 0, 1, "start", state.page.url, 0, true);
        throwIfAborted();
      }
    } finally {
      recorder.close();
    }
    const releaseDriver = release;
    release = undefined;
    await releaseDriver();
    throwIfAborted();
    pending.commit();
    session.save(state, sid);
    return state;
  } catch (error) {
    await release?.().catch(() => {});
    await detachPersistentDriver(sid).catch(() => {});
    forgetAllPagesClosed(sid);
    await stopChromeOnce();
    throw error;
  } finally {
    pending.finish();
  }
}

/** Keeps the lesson a call carries in site memory, under the kind of page the session is on. */
export function recordHostLesson(state: session.State, input: DoInput): void {
  if (input.lesson && memoryEnabled() && state.page?.url) {
    new SiteMemory(undefined, memoryUseEnabled()).recordLesson(state.page.url, input.lesson);
  }
}

export function applySessionUpdates(state: session.State, input: DoInput): void {
  const currentMode: SessionMode = state.read_only ? "read_only" : "normal";
  if (input.mode && input.mode !== currentMode) {
    throw new CliExit(
      `Cannot change session mode from "${currentMode}" to "${input.mode}" on an existing session. Close this session and start a new session with mode: "${input.mode}".`,
    );
  }
  const plan: Plan = state.plan;
  if (input.values) plan.values = mergeValues(plan.values ?? [], valuesFromRecord(input.values));
  if (input.files) {
    if (!engineFor(state.engine, state.browser ?? null).capabilities.files) throw new CliExit(NO_FILES);
    const incoming = valuesFromRecord(input.files).map((f) => ({ label: f.label, value: validateUploadPath(f.value) }));
    plan.files = mergeValues(plan.files ?? [], incoming);
  }
  if (input.goal && input.goal.trim() !== plan.goal) {
    plan.goal = input.goal.trim();
    state.checks_passed = false;
  }
  if (input.url && input.url !== state.page?.url) {
    state.checks_passed = false;
    delete plan.scanned;
  }
  if (input.checks !== undefined) {
    plan.checks = input.checks.length ? validateChecks(input.checks) : undefined;
    state.checks_passed = false;
  }
  if (input.allow_controls?.length && state.read_only) {
    state.read_only.allow = [...new Set([...state.read_only.allow, ...input.allow_controls])];
    if (plan.scanned?.length) plan.scanned = plan.scanned.filter((k) => !k.startsWith("read_list\n"));
  }
  if (input.allow_domains?.length) {
    const def = engineFor(state.engine, state.browser ?? null);
    if (!def.capabilities.allowedDomains)
      throw new CliExit(`Browser ${def.label} does not support allowed_domains enforcement.`);
    state.allowed_domains = [...new Set([...(state.allowed_domains ?? []), ...input.allow_domains])];
  }
  if (input.note) {
    plan.instructions = [...(plan.instructions ?? []), input.note];
    if (!input.restart && (!input.url || input.url === state.page?.url) && state.page?.url) {
      plan.whole_urls = [...new Set([...(plan.whole_urls ?? []), String(state.page.url)])];
    }
  }
  recordHostLesson(state, input);
  if (input.restart) {
    state.checks_passed = false;
    const nextAttempt = (plan.attempt ?? 1) + 1;
    if (nextAttempt > state.max_attempts)
      throw new CliExit(`Attempt limit (${state.max_attempts}) reached. Close session as blocked.`);
    plan.attempt = nextAttempt;
    const preserved = plan.scanned?.filter((k) => /^(reviews|orders|drilldown)\n/.test(k));
    if (preserved?.length) plan.scanned = preserved;
    else delete plan.scanned;
    if (input.note) plan.notes = [...(plan.notes ?? []), input.note];
    state.decisions = 0;
  }
  if (input.human_done) plan.instructions = [...(plan.instructions ?? []), HUMAN_DONE_MSG];
  if (input.screenshots !== undefined) state.screenshots = input.screenshots;
  const newView = buildView(input);
  if (newView) state.view = newView;
}
