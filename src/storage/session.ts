/**
 * The run state that survives between CLI calls (one JSON file per session, plus a lock), and the start and stop of
 * the session's browser, which is handed to the engine the state names (see engines/).
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveViewport, type Viewport } from "../browser/index.ts";
import { SessionError } from "../core/errors.ts";
import { quote, sleepAbortable } from "../core/format.ts";
import { writeFileAtomic } from "../core/fs.ts";
import { Redactor } from "../core/redactor.ts";
import type { PressEntry } from "../core/types.ts";
import { PROFILE_NAME } from "../engines/chrome.ts";
import { engineFor } from "../engines/index.ts";
import { alive, childExited, reachable } from "../engines/process.ts";
import { removeResultDir } from "./result-files.ts";
import { DEFAULT_ID, file, fileFor, home, id, tabPath, tabPathFor, use } from "./session-paths.ts";
import { STATE_VERSION, type State } from "./state.ts";

/** How long a browser may take to start. Tests set WIZ_BROWSER_STARTUP_MS higher: several suites at once load the machine. */
const STARTUP_MS = Number(process.env.WIZ_BROWSER_STARTUP_MS) || 15_000;

/** A command writes its pid right after it creates the lock; a lock empty for longer than this was left in between. */
const EMPTY_LOCK_MS = 2_000;

export type { State };
export { DEFAULT_ID, home, id, SessionError, STATE_VERSION, tabPath, use };

/** The value of --id (or --id=ID) in the arguments, for callers that look at the session before main() does. */
export function idFrom(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--id") return argv[i + 1] ?? "";
    if (argv[i].startsWith("--id=")) return argv[i].slice("--id=".length);
  }
  return DEFAULT_ID;
}

function path(sid?: string): string {
  return sid !== undefined ? fileFor(sid, "session", ".json") : file("session", ".json");
}

export function load(sid?: string): State | null {
  const filePath = path(sid);
  return existsSync(filePath) ? JSON.parse(readFileSync(filePath, "utf8")) : null;
}

/** Every session that is open, by id. */
export function active(): [string, State][] {
  if (!existsSync(home())) return [];
  const found: [string, State][] = [];
  for (const name of readdirSync(home())) {
    const match = /^session(?:-([A-Za-z0-9_-]+))?\.json$/.exec(name);
    if (!match) continue;
    try {
      found.push([match[1] ?? DEFAULT_ID, JSON.parse(readFileSync(join(home(), name), "utf8"))]);
    } catch {
      // A file being replaced; the next listing sees it.
    }
  }
  return found;
}

/**
 * One command at a time per session: two `run`s on the same Chrome would act twice. The lock holds the pid of the
 * command, so one left by a command that died is taken over. Returns the release function.
 */
export function lock(sid?: string): () => void {
  const targetId = sid ?? id();
  mkdirSync(home(), { recursive: true });
  const target = fileFor(targetId, "session", ".lock");
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(target, String(process.pid), { flag: "wx", mode: 0o600 });
      return () => {
        try {
          if (readFileSync(target, "utf8") === String(process.pid)) rmSync(target, { force: true });
        } catch {
          // Already removed or replaced by another process.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let holderText: string;
      let taking = false;
      try {
        holderText = readFileSync(target, "utf8");
        taking = holderText === "" && Date.now() - statSync(target).mtimeMs < EMPTY_LOCK_MS;
      } catch (readError) {
        if ((readError as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw readError;
      }
      const holder = Number.parseInt(holderText, 10);
      if (attempt > 0 || taking || (Number.isInteger(holder) && holder !== process.pid && alive(holder))) {
        throw new SessionError(
          `Session ${quote(targetId)} is busy: another wiz-browser command is using it (pid ${taking ? "not written yet" : holder}). Wait for it, or use another --id`,
        );
      }
      rmSync(target, { force: true });
    }
  }
}

export function save(state: State, sid?: string): void {
  writeFileAtomic(path(sid), JSON.stringify(state), { mode: 0o600 });
}

/** The press ledger of a loaded state, wherever it is kept (plan, or a kept session's top level). */
function ledgerOf(state: State): { entries?: { effect?: string; state?: string }[] } | undefined {
  return state.press_ledger ?? state.plan?.press_ledger;
}

/**
 * The record's labels, scopes and URLs with the entered values masked: a kept session drops the values,
 * so nothing could mask them when the record is reported.
 */
function maskEntered(state: State, entries: object[]): object[] {
  const redactor = new Redactor();
  const params = Object.entries(state.first_call_args?.params ?? {}).map(([label, value]) => ({ label, value }));
  for (const list of [params, state.plan?.values, state.plan?.files, state.retired_values]) {
    for (const { label, value } of list ?? []) redactor.addValue(label, String(value));
  }
  return (entries as PressEntry[]).map((e) => ({
    ...e,
    url: redactor.url(String(e.url ?? "")),
    ref: {
      ...e.ref,
      label: redactor.label(String(e.ref?.label ?? "")),
      scope: redactor.text(String(e.ref?.scope ?? "")),
    },
  }));
}

/**
 * Clears a session. Callers ending abnormally (shutdown, a dead process) pass `keepLedger`: then a
 * session whose press ledger holds a commit or upload keeps only the ledger, the format version and
 * the kept mark (press-safety section 4). An explicit host close always deletes.
 */
export function clear(sid?: string, options?: { keepResults?: boolean; force?: boolean; keepLedger?: boolean }): void {
  let state: State | null = null;
  try {
    state = load(sid);
  } catch {
    state = null;
  }
  const entries = state ? ledgerOf(state)?.entries : undefined;
  const keepLedger =
    !options?.force &&
    options?.keepLedger === true &&
    Boolean(state) &&
    entries?.some((e) => e.effect === "commit" && e.state !== "not_sent");
  if (state && !options?.keepResults) {
    try {
      removeResultDir(state);
    } catch {
      // An unreadable state names no folder; the session is cleared all the same.
    }
  }
  if (keepLedger && state && entries) {
    const stripped: State = {
      state_version: STATE_VERSION,
      press_kept: true,
      press_ledger: {
        ...(ledgerOf(state) as Record<string, unknown>),
        counts: [],
        entries: maskEntered(state, entries).map((e) => ({ ...e, inputsHash: null, valueHash: undefined })),
      },
    };
    save(stripped, sid);
  } else {
    rmSync(path(sid), { force: true });
  }
  rmSync(sid !== undefined ? tabPathFor(sid) : tabPath(), { force: true });
}

/** 'new' gives null; 'profile:NAME' gives NAME. */
export function parseSession(spec: string): string | null {
  if (spec === "new") return null;
  const at = spec.indexOf(":");
  const kind = at < 0 ? spec : spec.slice(0, at);
  const name = at < 0 ? "" : spec.slice(at + 1);
  if (kind !== "profile" || !PROFILE_NAME.test(name)) {
    throw new SessionError(`Expected --session new or profile:NAME, got ${quote(spec)}`);
  }
  return name;
}

// --- Start and stop ------------------------------------------------------------------------

/** profile=null makes a new temporary folder. A saved profile is kept when the run ends. */
export async function startChrome(
  options: {
    headed?: boolean;
    profile?: string | null;
    engine?: string;
    viewport?: Viewport;
    signal?: AbortSignal;
  } = {},
): Promise<State> {
  const viewport = options.viewport ?? resolveViewport();
  const state = await engineFor(options.engine).start({
    headed: options.headed ?? false,
    profile: options.profile ?? null,
    startupMs: STARTUP_MS,
    viewport,
    signal: options.signal,
  });
  // A session starts its life here, so this is where the format version is stamped — never on save,
  // which would quietly upgrade a state written by an older version.
  state.state_version = STATE_VERSION;
  return state;
}

export async function stopChrome(state: State): Promise<void> {
  await engineFor(state.engine, state.browser ?? null).stop(state);
}

/** For `profile login`: returns when the person closes the window, or until() is true. */
export async function waitUntilClosed(state: State, until: () => boolean, signal?: AbortSignal): Promise<void> {
  while (!until() && !signal?.aborted) {
    if (state.chrome === "windows") {
      if (!(await reachable(state.port))) return;
    } else if (childExited(state.pid) !== false) {
      return;
    }
    await sleepAbortable(500, signal);
  }
}

/** Removes a saved profile folder. */
export function deleteProfile(folder: string): void {
  rmSync(folder, { recursive: true, force: false });
}
