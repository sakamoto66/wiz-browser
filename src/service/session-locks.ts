/**
 * Session file locks held by an MCP process (persistent mode), and the check for sessions a process has left behind.
 */

import { alive } from "../engines/process.ts";
import * as session from "../storage/session.ts";
import {
  activeSessionOps,
  closingSessionIds,
  isPersistentMode,
  liveDrivers,
  pendingOpenings,
} from "./session-registry.ts";

/** Session file locks held by this process in persistent (MCP) mode, with re-entrant call refcounts. */
const heldSessionLocks = new Map<string, { release: () => void; refs: number }>();

function shouldKeepPersistentLock(sid: string): boolean {
  return (
    liveDrivers.has(sid) ||
    closingSessionIds.has(sid) ||
    pendingOpenings.has(sid) ||
    activeSessionOps.has(sid) ||
    session.load(sid) !== null
  );
}

/**
 * Ensures this process holds the file lock for `sid` in persistent (MCP) mode so another
 * MCP process or CLI command cannot reuse, mutate, or close the same session.
 * Re-entrant within the same process; kept while this process still owns an open session.
 */
export function acquirePersistentLock(sid: string): () => void {
  if (!isPersistentMode()) return () => {};
  let entry = heldSessionLocks.get(sid);
  if (!entry) {
    const release = session.lock(sid);
    entry = { release, refs: 0 };
    heldSessionLocks.set(sid, entry);
  }
  entry.refs++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releasePersistentLockRef(sid);
  };
}

function releasePersistentLockRef(sid: string): void {
  const current = heldSessionLocks.get(sid);
  if (!current) return;
  current.refs = Math.max(0, current.refs - 1);
  if (current.refs === 0 && !shouldKeepPersistentLock(sid)) {
    heldSessionLocks.delete(sid);
    current.release();
  }
}

export function releasePersistentLockIfUnused(sid: string): void {
  const entry = heldSessionLocks.get(sid);
  if (!entry || entry.refs > 0 || shouldKeepPersistentLock(sid)) return;
  heldSessionLocks.delete(sid);
  entry.release();
}

/** Releases every held lock that nothing in this process still uses. */
export function releaseAllUnusedPersistentLocks(): void {
  for (const id of [...heldSessionLocks.keys()]) {
    releasePersistentLockIfUnused(id);
  }
}

/**
 * Sessions left on disk that no live driver in this process holds: those this process started and then lost (a
 * restarted worker), and those whose MCP process has exited. A session of another live MCP process is not this one's
 * to close. A CLI session (no MCP or worker process in its id) belongs to its command.
 */
export function orphanedSessionIds(): string[] {
  return session
    .active()
    .map(([sid]) => sid)
    .filter((sid) => {
      const owner = /^(?:mcp|batch)-(\d+)-/.exec(sid);
      if (!owner) return false;
      const pid = Number(owner[1]);
      return pid === process.pid || !alive(pid);
    });
}
