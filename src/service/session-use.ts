/**
 * Selects the current session by id and loads or saves its state, refusing to write a session that is closing.
 */

import { CliExit, getContext } from "../commands/context.ts";
import * as session from "../storage/session.ts";
import { closingSessionIds } from "./session-registry.ts";

function sessionId(given?: string): string {
  return given?.trim() || session.DEFAULT_ID;
}

export function useSession(given?: string): string {
  const id = sessionId(given);
  session.use(id);
  return id;
}

export function requireActiveSession(given?: string): session.State {
  const id = useSession(given);
  const state = session.load(id);
  if (!state) {
    throw new CliExit(`No active session "${id}". Start one with browser_do.`);
  }
  if (state.press_kept === true) {
    throw new CliExit(
      `Session "${id}" was kept only for its press record, so nothing runs on it. Close it with browser_session(action: "close") to see the presses.`,
    );
  }
  getContext().log = state.log;
  return state;
}

/** Persists updated state for an existing session without recreating a cleared or closing session file. */
export function saveActiveSession(sid: string, state: session.State): void {
  if (closingSessionIds.has(sid)) return;
  const saved = session.load(sid);
  if (!saved) return;
  keepUpgrades(state, saved);
  session.save(state, sid);
}

/** A record seen sending stays a commit, even when `state` was read before that was saved. */
function keepUpgrades(state: session.State, saved: session.State): void {
  const commits = new Set<number>(
    (saved.plan?.press_ledger?.entries ?? [])
      .filter((e: { effect: string }) => e.effect === "commit")
      .map((e: { seq: number }) => e.seq),
  );
  for (const entry of state.plan?.press_ledger?.entries ?? []) {
    if (commits.has(entry.seq)) entry.effect = "commit";
  }
}

/**
 * The press gate's dedicated save mouth (press-safety section 4): writes the session now and verifies
 * by reloading it that the recorded press is really on disk. False means the press must not run.
 */
export function savePressLedger(sid: string, state: session.State): boolean {
  if (closingSessionIds.has(sid)) return false;
  try {
    const saved = session.load(sid);
    if (!saved) return false;
    keepUpgrades(state, saved);
    session.save(state, sid);
    const reloaded = session.load(sid);
    const want = state.plan?.press_ledger?.nextSeq;
    return reloaded?.plan?.press_ledger?.nextSeq === want && want !== undefined;
  } catch {
    return false;
  }
}

/**
 * A request seen between calls: marks that one record a commit in the session as it is saved now,
 * so a later call's state is not overwritten with the ended call's copy.
 */
export function savePressUpgrade(sid: string, seq: number): void {
  if (closingSessionIds.has(sid)) return;
  try {
    const latest = session.load(sid);
    const entry = latest?.plan?.press_ledger?.entries.find((e: { seq: number }) => e.seq === seq);
    if (!latest || !entry) return;
    entry.effect = "commit";
    session.save(latest, sid);
  } catch {
    // The upgrade stays in memory; the running call's next save carries it.
  }
}
