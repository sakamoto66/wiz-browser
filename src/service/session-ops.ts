/**
 * Registers the operations and session openings that run on a session, and winds them down for MCP shutdown.
 */

import { Browser } from "../browser/index.ts";
import { CliExit } from "../commands/context.ts";
import { sleep } from "../core/format.ts";
import { detachPersistentDriver } from "./session-drivers.ts";
import { acquirePersistentLock } from "./session-locks.ts";
import {
  type ActiveSessionOp,
  activeSessionOps,
  closingQueuedIds,
  closingSessionIds,
  forgetAllPagesClosed,
  isSessionClosing,
  liveDriverFor,
  type PendingOpening,
  pendingOpenings,
} from "./session-registry.ts";

export function throwIfOpAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new CliExit("Session operation aborted by MCP shutdown");
}

/** Recorder writes stop once the operation is aborted or its session is closing. */
export function canWriteRecorder(signal?: AbortSignal, sid?: string): (() => boolean) | undefined {
  if (!signal && sid === undefined) return undefined;
  return () => !(signal?.aborted || (sid !== undefined && isSessionClosing(sid)));
}

export function registerPendingOpening(
  sid: string,
  parentSignal: AbortSignal | undefined,
  cancelResources: () => Promise<void>,
): { signal: AbortSignal; commit: () => void; finish: () => void } {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort(parentSignal.reason);
    else parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const entry: PendingOpening = { controller, cancelResources, done };
  let set = pendingOpenings.get(sid);
  if (!set) {
    set = new Set();
    pendingOpenings.set(sid, set);
  }
  set.add(entry);
  const remove = () => {
    parentSignal?.removeEventListener("abort", onParentAbort);
    const current = pendingOpenings.get(sid);
    if (!current) return;
    current.delete(entry);
    if (current.size === 0) pendingOpenings.delete(sid);
  };
  return {
    signal: controller.signal,
    commit: () => {
      remove();
    },
    finish: () => {
      remove();
      resolveDone();
    },
  };
}

/** Resolves once every operation in `ahead` has ended, or throws as soon as `op` is aborted. */
async function waitForTurn(op: ActiveSessionOp, ahead: ActiveSessionOp[]): Promise<void> {
  if (ahead.length === 0) return;
  const { signal } = op.controller;
  op.waiting = true;
  let onAbort = () => {};
  const aborted = new Promise<void>((resolve) => {
    onAbort = resolve;
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  await Promise.race([Promise.all(ahead.map((o) => o.done)), aborted]);
  signal.removeEventListener("abort", onAbort);
  op.waiting = false;
  throwIfOpAborted(signal);
}

/**
 * Runs `fn` on the session after the operations that were asked for before it have ended. `fn` must load the state
 * itself: one loaded earlier would overwrite what those operations saved.
 */
export async function runSessionOp<T>(
  sid: string,
  fn: (op: { signal: AbortSignal; markClosing: () => void }) => Promise<T>,
  parentSignal?: AbortSignal,
): Promise<T> {
  if (!parentSignal && (closingSessionIds.has(sid) || closingQueuedIds.has(sid))) {
    throw new CliExit(`Session "${sid}" is closing.`);
  }
  const releaseLock = acquirePersistentLock(sid);
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort(parentSignal.reason);
    else parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  let releaseForClose!: () => void;
  const releasedForClose = new Promise<void>((resolve) => {
    releaseForClose = resolve;
  });
  const op: ActiveSessionOp = { controller, closing: false, waiting: false, releasedForClose, releaseForClose, done };
  let set = activeSessionOps.get(sid);
  if (!set) {
    set = new Set();
    activeSessionOps.set(sid, set);
  }
  const ahead = [...set];
  set.add(op);
  try {
    await waitForTurn(op, ahead);
    return await fn({
      signal: controller.signal,
      markClosing: () => {
        op.closing = true;
        // The close waits for the other operations and they wait for this one, so those still waiting end here.
        for (const other of activeSessionOps.get(sid) ?? []) {
          if (other.waiting) other.controller.abort(new CliExit(`Session "${sid}" is closing.`));
        }
        op.releaseForClose();
      },
    });
  } finally {
    parentSignal?.removeEventListener("abort", onParentAbort);
    set.delete(op);
    if (set.size === 0) activeSessionOps.delete(sid);
    op.releaseForClose();
    resolveDone();
    releaseLock();
  }
}

export async function waitForNonClosingSessionOps(sid: string): Promise<void> {
  while (true) {
    const pending = [...(activeSessionOps.get(sid) ?? [])].filter((o) => !o.closing && !o.controller.signal.aborted);
    if (pending.length === 0) return;
    await Promise.allSettled(pending.map((o) => o.releasedForClose));
  }
}

export async function abortSessionForShutdown(
  sid: string,
  budgetMs = 1500,
): Promise<{ waitedForClosing: boolean; abortedInFlight: boolean }> {
  const openings = [...(pendingOpenings.get(sid) ?? [])];
  const ops = [...(activeSessionOps.get(sid) ?? [])];
  const closingOps = ops.filter((o) => o.closing);
  const nonClosingOps = ops.filter((o) => !o.closing);

  let abortedInFlight = false;
  const deadline = performance.now() + budgetMs;

  for (const entry of openings) {
    abortedInFlight = true;
    entry.controller.abort(new CliExit("Session startup aborted by MCP shutdown"));
  }
  for (const op of nonClosingOps) {
    abortedInFlight = true;
    op.controller.abort(new CliExit("Session operation aborted by MCP shutdown"));
  }

  const openingCleanups = openings.map((entry) => entry.cancelResources().catch(() => {}));
  const nonClosingDone = nonClosingOps.length > 0 ? Promise.allSettled(nonClosingOps.map((o) => o.done)) : null;

  if (nonClosingDone) {
    await Promise.race([nonClosingDone, sleep(50)]);
  }

  // If non-closing ops are still blocked (e.g. on Playwright I/O), flush page-close timers and
  // update/preserve allPagesClosedInfo from live Browser state before detaching the driver.
  const stillRunning = nonClosingOps.some((o) => activeSessionOps.get(sid)?.has(o));
  if (stillRunning) {
    const live = liveDriverFor(sid);
    if (live instanceof Browser) {
      await live.flushPendingPageCloses();
      if (live.disconnectedUnexpectedly() || live.hasOpenTabs()) {
        forgetAllPagesClosed(sid);
      }
    }
    await detachPersistentDriver(sid).catch(() => {});
  }

  const waitTargets: Promise<unknown>[] = [
    ...openingCleanups,
    ...openings.map((e) => e.done),
    ...(nonClosingDone ? [nonClosingDone] : []),
  ];
  const remainingMs = Math.max(0, deadline - performance.now());
  if (waitTargets.length > 0 && remainingMs > 0) {
    await Promise.race([Promise.allSettled(waitTargets), sleep(remainingMs)]);
  }

  let waitedForClosing = false;
  if (closingOps.length > 0) {
    waitedForClosing = true;
    await Promise.allSettled(closingOps.map((o) => o.done));
  }
  return { waitedForClosing, abortedInFlight };
}
