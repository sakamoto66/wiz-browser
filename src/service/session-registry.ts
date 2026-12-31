/**
 * In-process state of the sessions this process holds: live drivers, sessions being opened or closed, and the
 * operations running on them. The session modules read and change it; this module imports none of them.
 */

import type { Driver } from "../browser/driver.ts";

export interface PendingOpening {
  controller: AbortController;
  cancelResources: () => Promise<void>;
  done: Promise<void>;
}

export interface ActiveSessionOp {
  controller: AbortController;
  closing: boolean;
  /** Waits for the operations that came before it, and has not touched the session yet. */
  waiting: boolean;
  releasedForClose: Promise<void>;
  releaseForClose: () => void;
  done: Promise<void>;
}

/** Live in-process drivers kept open across calls when running inside `wiz-browser mcp`. */
export const liveDrivers = new Map<string, Driver>();
export const pendingOpenings = new Map<string, Set<PendingOpening>>();
export const activeSessionOps = new Map<string, Set<ActiveSessionOp>>();
/** Sessions currently executing `performClose`, guarded against late `saveActiveSession` writes. */
export const closingSessionIds = new Set<string>();
export const closingQueuedIds = new Set<string>();

/** Latest page whose self-close left zero open tabs in the session, for `run_end` evidence. */
const allPagesClosedInfo = new Map<string, { url: string }>();
const interactiveAbortFns = new Set<() => void>();
let persistentMode = false;

export function markAllPagesClosed(id: string, url: string): void {
  allPagesClosedInfo.set(id, { url });
}

export function allPagesClosedFor(id: string): { url: string } | undefined {
  return allPagesClosedInfo.get(id);
}

export function forgetAllPagesClosed(id: string): void {
  allPagesClosedInfo.delete(id);
}

/** Forgets every session's self-close evidence and every closing mark (used when all sessions are closed). */
export function clearSessionMarks(): void {
  allPagesClosedInfo.clear();
  closingSessionIds.clear();
  closingQueuedIds.clear();
}

export function markSessionClosing(id: string, closing: boolean): void {
  if (closing) closingSessionIds.add(id);
  else closingSessionIds.delete(id);
}

export function markCloseQueued(id: string, queued: boolean): void {
  if (queued) closingQueuedIds.add(id);
  else closingQueuedIds.delete(id);
}

export function isSessionClosing(id: string): boolean {
  return closingSessionIds.has(id);
}

export function registerInteractiveAbort(fn: () => void): () => void {
  interactiveAbortFns.add(fn);
  return () => {
    interactiveAbortFns.delete(fn);
  };
}

export function abortInteractiveOps(): void {
  for (const fn of [...interactiveAbortFns]) {
    try {
      fn();
    } catch {
      // Best-effort abort.
    }
  }
}

export function getPendingOpeningIds(): string[] {
  return [...pendingOpenings.keys()];
}

export function getActiveSessionOpIds(): string[] {
  return [...activeSessionOps.keys()];
}

export function liveDriverFor(id: string): Driver | undefined {
  return liveDrivers.get(id);
}

export function liveSessionIds(): string[] {
  return [...liveDrivers.keys()];
}

export function enablePersistentMode(on = true): void {
  persistentMode = on;
}

export function isPersistentMode(): boolean {
  return persistentMode;
}
