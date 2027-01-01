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
  getContext().log = state.log;
  return state;
}

/** Persists updated state for an existing session without recreating a cleared or closing session file. */
export function saveActiveSession(sid: string, state: session.State): void {
  if (!closingSessionIds.has(sid) && session.load(sid)) session.save(state, sid);
}

/**
 * The press gate's dedicated save mouth (press-safety section 4): writes the session now and verifies
 * by reloading it that the recorded press is really on disk. False means the press must not run.
 */
export function savePressLedger(sid: string, state: session.State): boolean {
  if (closingSessionIds.has(sid) || !session.load(sid)) return false;
  try {
    session.save(state, sid);
    const reloaded = session.load(sid);
    const want = state.plan?.press_ledger?.nextSeq;
    return reloaded?.plan?.press_ledger?.nextSeq === want && want !== undefined;
  } catch {
    return false;
  }
}
