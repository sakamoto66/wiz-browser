/** Session creation and engine capability validation for `executeDo`. */

import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import * as agent from "../agent/index.ts";
import { resolveViewport } from "../browser/index.ts";
import { parseViewport } from "../browser/viewport.ts";
import { CliExit, deps, type Hooks } from "../commands/context.ts";
import { type Mask, maskStopRules } from "../core/mask.ts";
import { pageEvent, Recorder, safeUrl } from "../core/metrics.ts";
import type { Plan } from "../core/types.ts";
import * as authStore from "../storage/auth.ts";
import type { Playbook, SiteProfile } from "../storage/playbook.ts";
import { autoPrune } from "../storage/runs.ts";
import * as session from "../storage/session.ts";
import { STATE_VERSION } from "../storage/state.ts";
import { firstCallArgs } from "./do-later.ts";
import { maskFor, redactorForState } from "./do-log.ts";
import { assertEngineCapabilities } from "./do-receipt.ts";
import { resolveSessionSpec, valuesFromRecord } from "./do-spec.ts";
import { closeOnce } from "./once.ts";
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
import type { DoInput } from "./types.ts";
import { buildView } from "./view.ts";

const DEFAULT_MAX_ATTEMPTS = 3;

type SessionSpec = ReturnType<typeof resolveSessionSpec>;

/** What is decided, and refused, before a browser starts. */
function prepareLaunch(
  sid: string,
  input: DoInput,
  steps: SessionSpec["steps"],
  matchedPb: Playbook | null,
  matchedSite: SiteProfile | null,
  allowedDomains: string[],
  playbookViewport?: string,
) {
  const engine = resolveEngine({
    browser: input.browser,
    headed: Boolean(input.headed),
    profile: input.profile ?? null,
  });
  const rawHar = typeof input.har === "string" ? input.har.trim() || undefined : (input.har ?? undefined);
  const requestedHar = rawHar !== undefined ? rawHar : process.env.WIZ_BROWSER_HAR === "1" ? true : undefined;
  const effectiveAllowed = [...new Set([...(input.allow_domains ?? []), ...allowedDomains])];
  assertEngineCapabilities(input, engine, effectiveAllowed, steps);

  if (!process.env.TYPESAFE_API_KEY?.trim()) {
    throw new CliExit(
      "TYPESAFE_API_KEY is not set. Export TYPESAFE_API_KEY in your shell profile and restart your coding agent.",
    );
  }

  const rawViewport = playbookViewport ?? matchedPb?.viewport ?? matchedSite?.viewport;
  const viewport = rawViewport ? parseViewport(rawViewport, "playbook.viewport") : resolveViewport();
  forgetAllPagesClosed(sid);
  return { engine, requestedHar, effectiveAllowed, viewport };
}

function buildPlan(
  input: DoInput,
  spec: SessionSpec,
  matchedPb: Playbook | null,
  matchedSite: SiteProfile | null,
): Plan {
  const { goal, values, facts, notes, steps, playbookKind, fallback, waitMs, checkpoints, stopIf } = spec;
  const files = valuesFromRecord(input.files).map((f) => ({ label: f.label, value: validateUploadPath(f.value) }));
  const serviceDesc = matchedSite?.description || matchedPb?.title || matchedSite?.site || "";
  return {
    goal,
    values,
    ...(files.length ? { files } : {}),
    notes,
    ...(steps?.length ? { steps, step_cursor: 0 } : {}),
    ...(playbookKind ? { playbook_kind: playbookKind } : {}),
    ...(input.note ? { instructions: [input.note] } : {}),
    attempt: 1,
    attempt_started_ts: Date.now(),
    ...(facts.length ? { service: { description: serviceDesc, facts } } : {}),
    ...(checkpoints ? { checkpoints } : {}),
    ...(stopIf.length ? { stop_if: stopIf } : {}),
    ...(fallback ? { fallback } : {}),
    ...(waitMs !== undefined ? { wait_ms: waitMs } : {}),
  };
}

/** The HAR file to write, its folder made. */
function prepareHar(requestedHar: true | string | false | undefined, log: string): string | null {
  const harPath = !requestedHar ? null : resolve(typeof requestedHar === "string" ? requestedHar : harPathForLog(log));
  if (harPath) mkdirSync(dirname(harPath), { recursive: true, mode: 0o700 });
  return harPath;
}

/** Writes the start of the run log from the first observation. */
async function recordRunStart(
  state: session.State,
  driver: Awaited<ReturnType<typeof attachDriver>>["driver"],
  startUrl: string,
  mode: SessionSpec["mode"],
  mask: Mask,
  throwIfAborted: () => void,
): Promise<void> {
  const plan: Plan = state.plan;
  const recorder = new Recorder(state.log, undefined, redactorForState(state));
  try {
    recorder.event("run_start", {
      goal: mask(plan.goal),
      url: safeUrl(startUrl),
      task: state.task,
      playbook: state.playbook,
      mode,
      ...(plan.stop_if?.length ? { stop_if: maskStopRules(plan.stop_if, mask) } : {}),
    });
    const page = state.page as NonNullable<session.State["page"]>;
    recorder.event("page", pageEvent(page, 1));
    await agent.checkPage(driver, recorder, "start", 1, page.url);
    throwIfAborted();
    if (state.screenshots) {
      await agent.captureScreenshot(driver, recorder, 0, 1, "start", page.url, 0, true);
      throwIfAborted();
    }
  } finally {
    recorder.close();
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
  const spec = resolveSessionSpec(input, matchedPb, domainFacts);
  const { startUrl, mode } = spec;
  const { engine, requestedHar, effectiveAllowed, viewport } = prepareLaunch(
    sid,
    input,
    spec.steps,
    matchedPb,
    matchedSite,
    allowedDomains,
    playbookViewport,
  );

  let chromeState: session.State | null = null;
  const stopChromeOnce = closeOnce(() => chromeState, session.stopChrome);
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
    // Before the browser starts: a missing login should not cost a start.
    const savedLogin = input.auth ? authStore.load(input.auth).state : null;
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
    autoPrune(session.active().map(([, open]) => String(open.log ?? "")));
    const screenshots = input.screenshots ?? process.env.WIZ_BROWSER_SCREENSHOTS === "1";

    const harPath = prepareHar(requestedHar, log);
    const plan = buildPlan(input, spec, matchedPb, matchedSite);

    const viewInput: DoInput = {
      ...input,
      focus: input.focus?.length ? input.focus : (matchedPb?.focus ?? matchedSite?.focus),
      skip: input.skip?.length ? input.skip : (matchedPb?.skip ?? matchedSite?.skip),
    };

    const state: session.State = {
      ...chromeState,
      state_version: STATE_VERSION,
      first_call_args: firstCallArgs(input, {
        browser: engine,
        mode,
        playbook: matchedPb?.id ?? null,
        har: requestedHar ?? false,
      }),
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
      step_traces: [],
      check_items: [],
      phase_stop_if: spec.phaseStopIf,
      downloads: [],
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

    const restoreState = savedLogin ?? preAuthState ?? null;
    const attached = await attachDriver(state, restoreState ? null : startUrl, state.view, sid);
    release = attached.release;
    throwIfAborted();
    if (restoreState) {
      await attached.driver.restore(restoreState, startUrl);
      throwIfAborted();
    }
    state.page = await attached.driver.observe();
    throwIfAborted();
    await recordRunStart(state, attached.driver, startUrl, mode, maskFor(input, plan.values), throwIfAborted);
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
    session.clear(sid, { keepLedger: true }); // The driver has already noted its tab.
    throw error;
  } finally {
    pending.finish();
  }
}
