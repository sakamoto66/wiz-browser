/**
 * `browser_session`: session lifecycle, saved profiles, and saved logins (`auth`).
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import * as agent from "../agent/index.ts";
import { recordedEntries } from "../browser/har.ts";
import { Browser } from "../browser/index.ts";
import { parseExpectation } from "../check/index.ts";
import { CliExit, deps, type Hooks } from "../commands/context.ts";
import { quote } from "../core/format.ts";
import { Recorder, safeUrl } from "../core/metrics.ts";
import type { Item } from "../core/types.ts";
import { PROFILE_NAME, profileNames } from "../engines/chrome.ts";
import { engineFor } from "../engines/index.ts";
import * as authStore from "../storage/auth.ts";
import { memoryEnabled, memoryUseEnabled, SiteMemory } from "../storage/memory.ts";
import * as session from "../storage/session.ts";
import { reviewRun } from "./review.ts";
import {
  abortSessionForShutdown,
  acquirePersistentLock,
  allPagesClosedFor,
  attachDriver,
  detachPersistentDriver,
  forgetAllPagesClosed,
  getActiveSessionOpIds,
  getHooks,
  getPendingOpeningIds,
  liveDriverFor,
  liveSessionIds,
  markCloseQueued,
  markSessionClosing,
  orphanedSessionIds,
  registerInteractiveAbort,
  releasePersistentLockIfUnused,
  requireActiveSession,
  resolveEngine,
  sessionArtifacts,
  useSession,
  waitForNonClosingSessionOps,
} from "./runtime.ts";
import type { SessionAction, SessionInput, SessionResult } from "./types.ts";

const ALLOWED_CLOSE_STATUSES = new Set<string>(["done", "blocked", "budget", "error", "abandoned"]);
const closingSessions = new Map<string, Promise<SessionResult>>();

type ShutdownCloseHooksResolver = (
  sessionId: string,
  state: session.State,
) =>
  | Promise<{ hooks?: Hooks; after?: () => Promise<void> | void }>
  | { hooks?: Hooks; after?: () => Promise<void> | void };

function handleList(): SessionResult {
  const sessions = session.active().map(([id, st]) => ({
    id,
    url: String(st.page?.url ?? st.start_url ?? ""),
    goal: String(st.plan?.goal ?? ""),
    attempt: Number(st.plan?.attempt ?? 1),
  }));
  return { action: "list", sessions };
}

async function runVerifyHook(
  sid: string,
  state: session.State,
  hooks: Hooks,
): Promise<{ verified: boolean | null; evidence: unknown }> {
  if (!hooks.verify || !state.page) return { verified: null, evidence: undefined };
  let release: (() => Promise<void>) | undefined;
  try {
    const attached = await attachDriver(state, null, state.view, sid);
    release = attached.release;
    const raw = await hooks.verify(attached.driver as unknown as Browser, state);
    if (raw && typeof raw === "object" && "success" in raw) {
      return { verified: raw.success as boolean | null, evidence: (raw as { evidence?: unknown }).evidence };
    }
    return { verified: typeof raw === "boolean" ? raw : null, evidence: undefined };
  } catch (error) {
    return { verified: false, evidence: error instanceof Error ? error.message : String(error) };
  } finally {
    await release?.().catch(() => {});
  }
}

/** True when `done_when` is a check expectation (field:, text:, url:, ...), which code judges, not a sentence. */
function judgedByCode(doneWhen: string): boolean {
  try {
    parseExpectation(doneWhen);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether a run that ended as done is evidence enough for site memory to count its operations as worked: the host
 * said so itself, the task's verify() passed, or at least one checklist item was judged by code. A close that
 * only follows Jev's own DONE (`close: true`) is not.
 */
function doneIsEvidenced(state: session.State, input: SessionInput, verified: boolean | null): boolean {
  if (verified === true || !input.unconfirmed) return true;
  return (state.plan?.items ?? []).some((item: Item) => judgedByCode(item.done_when));
}

/** Keeps the lesson a close carries as a candidate, and tells the host how the user approves it. */
function keepCandidate(state: session.State, lesson: string | undefined): string | null {
  const url = state.page?.url;
  if (!lesson || !url || !memoryEnabled()) return null;
  if (!new SiteMemory().recordLesson(url, lesson)) return null;
  const { protocol, host, pathname } = new URL(url);
  return `Lesson kept as a candidate, not used yet. If the user agrees it is true: browser_playbook(action="approve", url="${protocol}//${host}${pathname}", lesson=<the same text>).`;
}

async function performClose(
  sid: string,
  input: SessionInput,
  hooks: Hooks,
  internal?: { shutdownFallback?: boolean },
): Promise<SessionResult> {
  const state = session.load(sid);
  if (!state) {
    forgetAllPagesClosed(sid);
    return { action: "close", session: sid, status: "already_closed", note: `No active session "${sid}".` };
  }
  markSessionClosing(sid, true);
  try {
    const live = liveDriverFor(sid);
    if (live instanceof Browser) await live.flushPendingPageCloses();
    const rawClosed = allPagesClosedFor(sid);
    const effectivePageClosed =
      rawClosed && live instanceof Browser
        ? live.disconnectedUnexpectedly() || live.hasOpenTabs()
          ? undefined
          : rawClosed
        : rawClosed;

    const status = internal?.shutdownFallback
      ? effectivePageClosed
        ? "closed_by_page"
        : "shutdown"
      : (input.status ?? "done");
    const reason =
      input.reason ??
      (status === "done"
        ? "Completed"
        : status === "closed_by_page"
          ? "Page closed itself"
          : status === "shutdown"
            ? "MCP exited without session close"
            : status);
    const tryQuiet = <T>(fn: () => T): T | undefined => {
      try {
        return fn();
      } catch {
        return undefined;
      }
    };
    let lessonNote: string | null = null;
    let review: ReturnType<typeof reviewRun> | undefined;
    try {
      // Once all tabs have closed, verify() has no live page to read: record the fact, do not attempt it.
      const { verified, evidence } = effectivePageClosed
        ? { verified: null, evidence: undefined }
        : await runVerifyHook(sid, state, hooks);
      lessonNote = tryQuiet(() => keepCandidate(state, input.lesson)) ?? null;
      review = tryQuiet(() => reviewRun(state, status));
      const harPath = state.har?.path;
      const harResult = harPath
        ? await finishHar(sid, harPath).catch((error) => ({
            entries: recordedEntries(harPath),
            error: error instanceof Error ? error.message : String(error),
          }))
        : null;
      if (
        ((status === "done" && !effectivePageClosed && verified !== false && doneIsEvidenced(state, input, verified)) ||
          (status === "shutdown" && verified === true)) &&
        memoryEnabled() &&
        Array.isArray(state.history) &&
        state.history.length > 0
      ) {
        tryQuiet(() => new SiteMemory(undefined, memoryUseEnabled()).confirm(state.history));
      }

      const actionsCount = agent.executed(state.history ?? []).length;
      const runEvidence = effectivePageClosed
        ? {
            page_closed: true,
            page_closed_url: safeUrl(effectivePageClosed.url),
            snapshot_url: safeUrl(state.page?.url),
            snapshot_title: state.page?.title ?? null,
            snapshot_step: actionsCount,
          }
        : evidence;

      const recorder = new Recorder(state.log);
      try {
        recorder.event("run_end", {
          status,
          reason,
          attempts: state.plan?.attempt ?? 1,
          actions: actionsCount,
          decisions: state.decisions ?? 0,
          verified,
          ...(input.exempt_items?.length ? { exempted_items: input.exempt_items } : {}),
          ...(harResult && !harResult.error ? { har_entries: harResult.entries } : {}),
          ...(harResult?.error ? { har_error: harResult.error } : {}),
          ...(runEvidence !== undefined ? { evidence: runEvidence } : {}),
        });
      } finally {
        recorder.close();
      }
      return {
        action: "close",
        session: sid,
        status,
        attempts: state.plan?.attempt ?? 1,
        log: state.log,
        ...sessionArtifacts(state),
        ...(verified !== null && !hooks.hideVerified ? { verified } : {}),
        ...(lessonNote ? { note: lessonNote } : {}),
        ...(review ? { review } : {}),
      };
    } finally {
      await detachPersistentDriver(sid).catch(() => {});
      await session.stopChrome(state).catch(() => {});
      session.clear(sid);
      forgetAllPagesClosed(sid);
    }
  } finally {
    markSessionClosing(sid, false);
    releasePersistentLockIfUnused(sid);
  }
}

/** The HAR's entry count, after writing what a live connection still holds. */
async function finishHar(sid: string, path: string): Promise<{ entries: number; error?: string }> {
  const written = await liveDriverFor(sid)?.stopHar?.();
  return written ?? { entries: recordedEntries(path) };
}

async function closeSessionInternal(
  sid: string,
  input: SessionInput,
  hooks: Hooks,
  internal?: { shutdownFallback?: boolean },
): Promise<{ result: SessionResult; waitedForInProgress: boolean }> {
  const releaseLock = internal?.shutdownFallback ? () => {} : acquirePersistentLock(sid);
  try {
    let waitedForInProgress = false;
    while (true) {
      const inProgress = closingSessions.get(sid);
      if (!inProgress) break;
      waitedForInProgress = true;
      await inProgress.catch(() => {});
      if (!internal?.shutdownFallback || !session.load(sid)) {
        return {
          result: { action: "close", session: sid, status: "already_closed", note: `No active session "${sid}".` },
          waitedForInProgress,
        };
      }
    }
    const run = (async () => {
      if (!internal?.shutdownFallback) {
        markCloseQueued(sid, true);
        try {
          await waitForNonClosingSessionOps(sid);
        } finally {
          markCloseQueued(sid, false);
        }
      }
      return await performClose(sid, input, hooks, internal);
    })();
    closingSessions.set(sid, run);
    try {
      return { result: await run, waitedForInProgress };
    } finally {
      closingSessions.delete(sid);
    }
  } finally {
    releaseLock();
  }
}

async function handleClose(
  input: SessionInput,
  hooks: Hooks,
  internal?: { shutdownFallback?: boolean },
): Promise<SessionResult> {
  if (!internal?.shutdownFallback && input.status !== undefined && !ALLOWED_CLOSE_STATUSES.has(input.status)) {
    throw new CliExit(
      `Invalid close status "${input.status}". Expected one of: done, blocked, budget, error, abandoned.`,
    );
  }
  const sid = useSession(input.session);
  const { result } = await closeSessionInternal(sid, input, hooks, internal);
  return result;
}

/**
 * MCP-exit fallback: close every still-open persistent session through the full close sequence
 * (verify with hooks resolved from `resolveHooks`, HAR stop, memory confirm, `run_end`, cleanup)
 * instead of silently dropping the browser. A session whose tabs all closed themselves (while
 * still connected) is recorded as `closed_by_page` without attempting verify.
 */
export async function closeOpenSessionsForShutdown(
  resolveHooks?: ShutdownCloseHooksResolver,
): Promise<{ waitedForInProgressClose: boolean; abortedInFlight: boolean }> {
  let waitedForInProgressClose = false;
  let abortedInFlight = false;
  const sids = [
    ...new Set([
      ...liveSessionIds(),
      ...closingSessions.keys(),
      ...getPendingOpeningIds(),
      ...getActiveSessionOpIds(),
      ...orphanedSessionIds(),
    ]),
  ];
  await Promise.allSettled(
    sids.map(async (sid) => {
      const opReport = await abortSessionForShutdown(sid);
      if (opReport.waitedForClosing) waitedForInProgressClose = true;
      if (opReport.abortedInFlight) abortedInFlight = true;

      const state = session.load(sid);
      if (!state) {
        const inProgress = closingSessions.get(sid);
        if (inProgress) {
          waitedForInProgressClose = true;
          await inProgress.catch(() => {});
        }
        await detachPersistentDriver(sid).catch(() => {});
        forgetAllPagesClosed(sid);
        return;
      }
      let resolved: { hooks?: Hooks; after?: () => Promise<void> | void } | undefined;
      try {
        resolved = resolveHooks ? await resolveHooks(sid, state) : undefined;
      } catch {
        resolved = undefined;
      }
      if (state.task && resolved === undefined) {
        // A process with no close-fallback hooks of its own must not close a task session on shutdown:
        // it would record verified=null and clear the session before the process that can verify it gets to.
        return;
      }
      let closedByFallback = true;
      try {
        const { result, waitedForInProgress } = await closeSessionInternal(
          sid,
          { action: "close", session: sid },
          resolved?.hooks ?? {},
          { shutdownFallback: true },
        );
        if (waitedForInProgress) waitedForInProgressClose = true;
        if (result.status === "already_closed") {
          closedByFallback = false;
          await detachPersistentDriver(sid).catch(() => {});
          forgetAllPagesClosed(sid);
        }
      } catch {
        // The full close could not run (e.g. the browser is already gone or log failed): fall back to raw cleanup.
        try {
          const latest = session.load(sid);
          if (latest) {
            await detachPersistentDriver(sid).catch(() => {});
            await session.stopChrome(latest).catch(() => {});
            session.clear(sid);
          } else {
            await detachPersistentDriver(sid).catch(() => {});
          }
        } catch {
          // Nothing left to clean through the state file.
        }
        forgetAllPagesClosed(sid);
      } finally {
        if (closedByFallback) {
          await Promise.resolve(resolved?.after?.()).catch(() => {});
        }
        releasePersistentLockIfUnused(sid);
      }
    }),
  );
  return { waitedForInProgressClose, abortedInFlight };
}

/** The saved profiles of the browser asked for, else of the one a profile session would run on. */
function profilesRoot(input: SessionInput): string {
  const name = input.browser ?? resolveEngine({ chrome: input.chrome, headed: true, profile: input.name ?? "-" });
  const root = engineFor(name).profilesRoot?.();
  if (root) return root;
  if (input.browser) throw new CliExit(`Browser ${name} has no saved profile.`);
  return engineFor("chrome").profilesRoot?.() as string;
}

function handleProfileDelete(input: SessionInput): SessionResult {
  if (!input.name) throw new CliExit('`name` is required for action="profile_delete".');
  const root = profilesRoot(input);
  if (!PROFILE_NAME.test(input.name)) throw new CliExit(`Invalid profile name: ${quote(input.name)}`);
  const folder = join(root, input.name);
  if (!existsSync(folder)) throw new CliExit(`Profile not found: ${input.name}`);
  session.deleteProfile(folder);
  return { action: "profile_delete", note: `Deleted profile "${input.name}".` };
}

async function handleProfileLogin(input: SessionInput): Promise<SessionResult> {
  if (!input.name) throw new CliExit('`name` is required for action="profile_login".');
  let aborted = false;
  const controller = new AbortController();
  const unregisterAbort = registerInteractiveAbort(() => {
    aborted = true;
    controller.abort(new CliExit("Profile login aborted by MCP shutdown"));
  });
  let chromeState: session.State | null = null;
  try {
    chromeState = await deps.startChrome({
      headed: true,
      profile: input.name,
      engine: resolveEngine({ browser: input.browser, chrome: input.chrome, headed: true, profile: input.name }),
      signal: controller.signal,
    });
    if (aborted) throw new CliExit("Profile login aborted by MCP shutdown");
    if (input.url) {
      const b = await engineFor(chromeState.engine, chromeState.browser ?? null).attach(chromeState, input.url);
      await b.close().catch(() => {});
    }
    const deadline = Date.now() + 15 * 60_000;
    await session.waitUntilClosed(chromeState, () => aborted || Date.now() >= deadline, controller.signal);
    return {
      action: "profile_login",
      note: `Saved login profile "${input.name}". Reminder: signed-in pages operated with this profile are sent to Jev (TypeSafe API).`,
    };
  } finally {
    unregisterAbort();
    if (chromeState) await session.stopChrome(chromeState).catch(() => {});
  }
}

function handleAuthDelete(input: SessionInput): SessionResult {
  if (!input.name) throw new CliExit('`name` is required for action="auth_delete".');
  if (!authStore.remove(input.name)) throw new CliExit(`Saved login not found: ${input.name}`);
  return { action: "auth_delete", note: `Deleted saved login "${input.name}".` };
}

async function handleAuthSave(input: SessionInput): Promise<SessionResult> {
  if (!input.name) throw new CliExit('`name` is required for action="auth_save".');
  const state = requireActiveSession(input.session);
  const sid = session.id();
  const releaseLock = acquirePersistentLock(sid);
  try {
    const { driver, release } = await attachDriver(state, null, state.view, sid);
    try {
      authStore.save(input.name, await driver.storageState());
      const saved = authStore.load(input.name);
      return {
        action: "auth_save",
        note: `Saved login "${input.name}" (${authStore.summary(saved)}). Never print or commit ~/.wiz-browser/state/auth files.`,
      };
    } finally {
      await release();
    }
  } finally {
    releaseLock();
  }
}

const SESSION_HANDLERS: Record<
  SessionAction,
  (input: SessionInput, hooks: Hooks) => SessionResult | Promise<SessionResult>
> = {
  list: () => handleList(),
  close: handleClose,
  profile_list: (input) => ({ action: "profile_list", profiles: profileNames(profilesRoot(input)) }),
  profile_delete: handleProfileDelete,
  profile_login: handleProfileLogin,
  auth_list: () => ({ action: "auth_list", auths: authStore.names() }),
  auth_delete: handleAuthDelete,
  auth_save: handleAuthSave,
};

export async function executeSession(input: SessionInput, hooksOverride?: Hooks): Promise<SessionResult> {
  const handler = SESSION_HANDLERS[input.action];
  if (!handler) throw new CliExit(`Unknown session action: ${input.action}`);
  return await handler(input, getHooks(hooksOverride));
}
