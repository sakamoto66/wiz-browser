/**
 * `browser_session`: session lifecycle, saved profiles, and saved logins (`auth`).
 */

import * as agent from "../agent/index.ts";
import { recordedEntries } from "../browser/har.ts";
import { Browser } from "../browser/index.ts";
import { CliExit, type Hooks } from "../commands/context.ts";
import { masker } from "../core/mask.ts";
import { Recorder, safeUrl } from "../core/metrics.ts";
import { memoryEnabled, memoryUseEnabled, SiteMemory } from "../storage/memory.ts";
import * as session from "../storage/session.ts";
import { redactorForState } from "./do-log.ts";
import { pressSummaryFor } from "./press-summary.ts";
import { reviewRun } from "./review.ts";
import * as rt from "./runtime.ts";
import {
  doneIsEvidenced,
  finishHar,
  handleAuthDelete,
  handleAuthList,
  handleAuthSave,
  handleDiagnostics,
  handleList,
  handleProfileDelete,
  handleProfileList,
  handleProfileLogin,
  keepCandidate,
  runVerifyHook,
} from "./session-profiles.ts";
import type { SessionAction, SessionInput, SessionResult } from "./types.ts";

const ALLOWED_CLOSE_STATUSES = new Set<string>([
  "done",
  "stopped",
  "failed",
  "blocked",
  "budget",
  "error",
  "abandoned",
]);
const closingSessions = new Map<string, Promise<SessionResult>>();

type ShutdownCloseHooksResolver = (
  sessionId: string,
  state: session.State,
) =>
  | Promise<{ hooks?: Hooks; after?: () => Promise<void> | void }>
  | { hooks?: Hooks; after?: () => Promise<void> | void };

function tryQuiet<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

async function performClose(
  sid: string,
  input: SessionInput,
  hooks: Hooks,
  internal?: { shutdownFallback?: boolean },
): Promise<SessionResult> {
  const state = session.load(sid);
  if (!state) {
    rt.forgetAllPagesClosed(sid);
    return { action: "close", session: sid, status: "already_closed", note: `No active session "${sid}".` };
  }
  if (state.press_kept === true) {
    // The call that ended abnormally may never have replied, so the record is reported before it goes.
    const presses = pressSummaryFor(state);
    session.clear(sid, { force: true });
    rt.forgetAllPagesClosed(sid);
    return {
      action: "close",
      session: sid,
      status: input.status ?? "done",
      ...(presses.length ? { presses } : {}),
      note: "Kept press record discarded.",
    };
  }
  rt.markSessionClosing(sid, true);
  try {
    const live = rt.liveDriverFor(sid);
    if (live instanceof Browser) await live.flushPendingPageCloses();
    const rawClosed = rt.allPagesClosedFor(sid);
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
    try {
      const { verified, evidence } = effectivePageClosed
        ? { verified: null, evidence: undefined }
        : await runVerifyHook(sid, state, hooks);
      const lessonNote = tryQuiet(() => keepCandidate(state, input.lesson)) ?? null;
      const review = tryQuiet(() => reviewRun(state, status));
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
        tryQuiet(() => new SiteMemory(undefined, memoryUseEnabled(), redactorForState(state)).confirm(state.history));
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

      const recorder = new Recorder(state.log, undefined, redactorForState(state));
      try {
        recorder.event("run_end", {
          status,
          reason: masker(state.plan?.values ?? [])(reason),
          attempts: state.plan?.attempt ?? 1,
          actions: actionsCount,
          decisions: state.decisions ?? 0,
          verified,
          ...(harResult && !harResult.error ? { har_entries: harResult.entries } : {}),
          ...(harResult?.error ? { har_error: harResult.error } : {}),
          ...(runEvidence !== undefined ? { evidence: runEvidence } : {}),
        });
      } finally {
        recorder.close();
      }
      const presses = pressSummaryFor(state);
      return {
        action: "close",
        session: sid,
        status,
        attempts: state.plan?.attempt ?? 1,
        ...(presses.length ? { presses } : {}),
        log: state.log,
        ...rt.sessionArtifacts(state),
        ...(verified !== null && !hooks.hideVerified ? { verified } : {}),
        ...(lessonNote ? { note: lessonNote } : {}),
        ...(review ? { review } : {}),
      };
    } finally {
      await rt.detachPersistentDriver(sid).catch(() => {});
      await session.stopChrome(state).catch(() => {});
      session.clear(sid, { keepResults: Boolean(input.keep_results), keepLedger: internal?.shutdownFallback === true });
      rt.forgetAllPagesClosed(sid);
    }
  } finally {
    rt.markSessionClosing(sid, false);
    rt.releasePersistentLockIfUnused(sid);
  }
}

async function closeSessionInternal(
  sid: string,
  input: SessionInput,
  hooks: Hooks,
  internal?: { shutdownFallback?: boolean },
): Promise<{ result: SessionResult; waitedForInProgress: boolean }> {
  const releaseLock = internal?.shutdownFallback ? () => {} : rt.acquirePersistentLock(sid);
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
        rt.markCloseQueued(sid, true);
        try {
          await rt.waitForNonClosingSessionOps(sid);
        } finally {
          rt.markCloseQueued(sid, false);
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
      `Invalid close status "${input.status}". Expected one of: done, stopped, failed, blocked, budget, error, abandoned.`,
    );
  }
  const sid = rt.useSession(input.session);
  const { result } = await closeSessionInternal(sid, input, hooks, internal);
  return result;
}

/**
 * MCP-exit fallback: close every still-open persistent session through the full close sequence
 * (verify with hooks resolved from `resolveHooks`, HAR stop, memory confirm, `run_end`, cleanup).
 */
export async function closeOpenSessionsForShutdown(
  resolveHooks?: ShutdownCloseHooksResolver,
): Promise<{ waitedForInProgressClose: boolean; abortedInFlight: boolean }> {
  let waitedForInProgressClose = false;
  let abortedInFlight = false;
  const sids = [
    ...new Set([
      ...rt.liveSessionIds(),
      ...closingSessions.keys(),
      ...rt.getPendingOpeningIds(),
      ...rt.getActiveSessionOpIds(),
      ...rt.orphanedSessionIds(),
    ]),
  ];
  await Promise.allSettled(
    sids.map(async (sid) => {
      const opReport = await rt.abortSessionForShutdown(sid);
      if (opReport.waitedForClosing) waitedForInProgressClose = true;
      if (opReport.abortedInFlight) abortedInFlight = true;

      const state = session.load(sid);
      // A kept record is deleted only by the host's close (section 4).
      if (state?.press_kept === true) {
        await rt.detachPersistentDriver(sid).catch(() => {});
        rt.forgetAllPagesClosed(sid);
        return;
      }
      if (!state) {
        const inProgress = closingSessions.get(sid);
        if (inProgress) {
          waitedForInProgressClose = true;
          await inProgress.catch(() => {});
        }
        await rt.detachPersistentDriver(sid).catch(() => {});
        rt.forgetAllPagesClosed(sid);
        return;
      }
      let resolved: { hooks?: Hooks; after?: () => Promise<void> | void } | undefined;
      try {
        resolved = resolveHooks ? await resolveHooks(sid, state) : undefined;
      } catch {
        resolved = undefined;
      }
      if (state.task && resolved === undefined) return;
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
          await rt.detachPersistentDriver(sid).catch(() => {});
          rt.forgetAllPagesClosed(sid);
        }
      } catch {
        try {
          const latest = session.load(sid);
          if (latest) {
            await rt.detachPersistentDriver(sid).catch(() => {});
            await session.stopChrome(latest).catch(() => {});
            session.clear(sid, { keepLedger: true });
          } else {
            await rt.detachPersistentDriver(sid).catch(() => {});
          }
        } catch {
          // Nothing left to clean through the state file.
        }
        rt.forgetAllPagesClosed(sid);
      } finally {
        if (closedByFallback) await Promise.resolve(resolved?.after?.()).catch(() => {});
        rt.releasePersistentLockIfUnused(sid);
      }
    }),
  );
  return { waitedForInProgressClose, abortedInFlight };
}

const SESSION_HANDLERS: Record<
  SessionAction,
  (input: SessionInput, hooks: Hooks) => SessionResult | Promise<SessionResult>
> = {
  list: () => handleList(),
  close: handleClose,
  diagnostics: handleDiagnostics,
  profile_list: handleProfileList,
  profile_delete: handleProfileDelete,
  profile_login: handleProfileLogin,
  auth_list: handleAuthList,
  auth_delete: handleAuthDelete,
  auth_save: handleAuthSave,
};

export async function executeSession(input: SessionInput, hooksOverride?: Hooks): Promise<SessionResult> {
  const handler = SESSION_HANDLERS[input.action];
  if (!handler) throw new CliExit(`Unknown session action: ${input.action}`);
  return await handler(input, rt.getHooks(hooksOverride));
}
