/**
 * Session & browser lifecycle runtime shared by MCP (in-process persistent drivers) and CLI (attach per command).
 */

import { randomBytes } from "node:crypto";
import { chmodSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Driver } from "../browser/driver.ts";
import { Browser, type PageClosedInfo, type ViewChoice } from "../browser/index.ts";
import { CliExit, deps, getContext, type Hooks, initDefaultPolicy } from "../commands/context.ts";
import { SessionError } from "../core/errors.ts";
import { sleep, stamp } from "../core/format.ts";
import { isDir } from "../core/fs.ts";
import { logOnce, Recorder, safeUrl } from "../core/metrics.ts";
import { type Policy, PolicyError } from "../core/types.ts";
import * as workspace from "../core/workspace.ts";
import { loadBrowsers } from "../engines/config.ts";
import { chooseEngine, engineFor } from "../engines/index.ts";
import { alive } from "../engines/process.ts";
import { JevPolicy } from "../policies/jev.ts";
import { loadPlaybook, notFoundMessage, type Playbook } from "../storage/playbook.ts";
import * as session from "../storage/session.ts";

export { compactElements, compactPageText } from "./observe-format.ts";
export { validateUploadPath } from "./upload-path.ts";

initDefaultPolicy((options) => new JevPolicy(options));

/** Live in-process drivers kept open across calls when running inside `wiz-browser mcp`. */
const liveDrivers = new Map<string, Driver>();
let persistentMode = false;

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
  if (!persistentMode) return () => {};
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

/** Latest page whose self-close left zero open tabs in the session, for `run_end` evidence. */
const allPagesClosedInfo = new Map<string, { url: string }>();

/** Sessions currently executing `performClose`, guarded against late `saveActiveSession` writes. */
const closingSessionIds = new Set<string>();
const closingQueuedIds = new Set<string>();

interface PendingOpening {
  controller: AbortController;
  cancelResources: () => Promise<void>;
  done: Promise<void>;
}

interface ActiveSessionOp {
  controller: AbortController;
  closing: boolean;
  releasedForClose: Promise<void>;
  releaseForClose: () => void;
  done: Promise<void>;
}

const pendingOpenings = new Map<string, Set<PendingOpening>>();
const activeSessionOps = new Map<string, Set<ActiveSessionOp>>();
const interactiveAbortFns = new Set<() => void>();

export function markAllPagesClosed(id: string, url: string): void {
  allPagesClosedInfo.set(id, { url });
}

export function allPagesClosedFor(id: string): { url: string } | undefined {
  return allPagesClosedInfo.get(id);
}

export function forgetAllPagesClosed(id: string): void {
  allPagesClosedInfo.delete(id);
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

export function throwIfOpAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new CliExit("Session operation aborted by MCP shutdown");
}

function canWriteRecorder(signal?: AbortSignal, sid?: string): (() => boolean) | undefined {
  if (!signal && sid === undefined) return undefined;
  return () => !(signal?.aborted || (sid !== undefined && isSessionClosing(sid)));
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

export function getPendingOpeningIds(): string[] {
  return [...pendingOpenings.keys()];
}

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
  const op: ActiveSessionOp = { controller, closing: false, releasedForClose, releaseForClose, done };
  let set = activeSessionOps.get(sid);
  if (!set) {
    set = new Set();
    activeSessionOps.set(sid, set);
  }
  set.add(op);
  try {
    return await fn({
      signal: controller.signal,
      markClosing: () => {
        op.closing = true;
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

export function getActiveSessionOpIds(): string[] {
  return [...activeSessionOps.keys()];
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

export function liveDriverFor(id: string): Driver | undefined {
  return liveDrivers.get(id);
}

export function liveSessionIds(): string[] {
  return [...liveDrivers.keys()];
}

/**
 * Sessions left on disk that no live driver in this process holds: those this process started and then lost (a
 * restarted worker), and those whose MCP process has exited. A session of another live MCP process is not this one's
 * to close. A CLI session (no MCP process in its id) belongs to its command.
 */
export function orphanedSessionIds(): string[] {
  return session
    .active()
    .map(([sid]) => sid)
    .filter((sid) => {
      const owner = /^mcp-(\d+)-/.exec(sid);
      if (!owner) return false;
      const pid = Number(owner[1]);
      return pid === process.pid || !alive(pid);
    });
}

export function enablePersistentMode(on = true): void {
  persistentMode = on;
}

export function isPersistentMode(): boolean {
  return persistentMode;
}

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

export function defaultLog(name: string): string {
  const customLog = process.env.WIZ_BROWSER_LOG?.trim();
  if (customLog) return resolve(customLog);
  const runs = join(workspace.home(), "runs");
  if (isDir(runs)) chmodSync(runs, 0o700);
  return join(runs, `${stamp()}-${randomBytes(3).toString("hex")}`, `${name}.jsonl`);
}

export function harPathForLog(logPath: string): string {
  return join(dirname(logPath), `${basename(logPath, ".jsonl")}.har`);
}

function screenshotsDirForLog(logPath: string): string {
  return join(dirname(logPath), `${basename(logPath, ".jsonl")}-screenshots`);
}

/** Returns output artifact paths (`har`, `screenshots`) enabled on `state` or via `WIZ_BROWSER_SCREENSHOTS=1`. */
export function sessionArtifacts(state: { log?: unknown; har?: unknown; screenshots?: unknown }): {
  har?: string;
  screenshots?: string;
} {
  const harObj = state.har && typeof state.har === "object" ? (state.har as { path?: unknown }) : null;
  const har = typeof harObj?.path === "string" ? harObj.path : undefined;
  const shotsEnabled =
    typeof state.screenshots === "boolean" ? state.screenshots : process.env.WIZ_BROWSER_SCREENSHOTS === "1";
  const screenshots =
    shotsEnabled && typeof state.log === "string" && state.log ? screenshotsDirForLog(state.log) : undefined;
  return {
    ...(har ? { har } : {}),
    ...(screenshots ? { screenshots } : {}),
  };
}

export function jevDiagnostic(error: Error): { jev?: Record<string, unknown> } {
  return error instanceof PolicyError && error.diagnostic ? { jev: error.diagnostic } : {};
}

export function resolveEngine(
  options: { browser?: string; chrome?: string; headed?: boolean; profile?: string | null } = {},
): string {
  const raw =
    options.browser ||
    (options.chrome === "windows" ? "chrome:windows" : options.chrome === "linux" ? "chrome" : null) ||
    process.env.WIZ_BROWSER_ENGINE ||
    loadBrowsers().fallback ||
    "auto";
  return chooseEngine(raw, { headed: Boolean(options.headed), profile: options.profile ?? null });
}

/** A session whose browser is gone (closed, or left by an older version) says what to do instead of a raw socket error. */
function refusedBrowser(error: unknown, id: string): unknown {
  if (!(error instanceof Error) || !error.message.includes("ECONNREFUSED")) return error;
  return new SessionError(
    `The browser of session "${id}" is not running (it was closed, or the session is left from an older version). Close it with browser_session(action: "close", session: "${id}", status: "abandoned") and start a new session.`,
  );
}

export async function attachDriver(
  state: session.State,
  url: string | null = null,
  view?: ViewChoice | null,
  sid?: string,
): Promise<{ driver: Driver; release: () => Promise<void> }> {
  const id = sid ?? session.id();
  if (persistentMode && liveDrivers.has(id)) {
    const existing = liveDrivers.get(id) as Driver;
    if (view !== undefined) existing.view = view;
    if (url && existing.goto) await existing.goto(url);
    return { driver: existing, release: async () => {} };
  }
  const onPageClosed = ({ url: closedUrl, remainingTabs }: PageClosedInfo) => {
    if (closedUrl === "about:blank" && remainingTabs > 0) return;
    if (remainingTabs === 0) markAllPagesClosed(id, closedUrl);
    if (typeof state.log === "string" && state.log) {
      try {
        logOnce(state.log, "page_closed", { url: safeUrl(closedUrl), remaining_tabs: remainingTabs });
      } catch {
        // Never throw from Playwright's synchronous close event emitter.
      }
    }
  };
  const engine = engineFor(state.engine, state.browser ?? null);
  const driver = await engine
    .attach(
      state,
      url,
      view,
      (count) => {
        logOnce(state.log, "stuck_tabs_closed", { count });
      },
      onPageClosed,
      id,
      undefined,
      persistentMode && engine.capabilities.sharedContext ? true : undefined,
    )
    .catch((error: unknown) => {
      throw refusedBrowser(error, id);
    });
  if (persistentMode) {
    liveDrivers.set(id, driver);
    return { driver, release: async () => {} };
  }
  return {
    driver,
    release: async () => {
      await driver.close();
    },
  };
}

export async function detachPersistentDriver(id: string): Promise<void> {
  const driver = liveDrivers.get(id);
  if (!driver) return;
  liveDrivers.delete(id);
  await driver.close().catch(() => {});
}

export async function closeAllPersistentSessions(): Promise<void> {
  const entries = [...liveDrivers.keys()];
  for (const id of entries) {
    await detachPersistentDriver(id);
    forgetAllPagesClosed(id);
    const state = session.load(id);
    if (state) {
      await session.stopChrome(state).catch(() => {});
      session.clear(id);
    }
    releasePersistentLockIfUnused(id);
  }
  allPagesClosedInfo.clear();
  closingSessionIds.clear();
  closingQueuedIds.clear();
  for (const id of [...heldSessionLocks.keys()]) {
    releasePersistentLockIfUnused(id);
  }
}

function createPolicy(signal?: AbortSignal): Policy {
  return deps.policy(signal ? { signal } : undefined);
}

/** Runs `fn` with a fresh policy and log Recorder, guaranteeing cleanup in `finally`. */
export async function withPolicyRecorder<T>(
  logPath: string,
  fn: (policy: Policy, recorder: Recorder) => Promise<T>,
  options?: { signal?: AbortSignal; sessionId?: string },
): Promise<T> {
  const policy = createPolicy(options?.signal);
  const recorder = new Recorder(logPath, canWriteRecorder(options?.signal, options?.sessionId));
  try {
    return await fn(policy, recorder);
  } finally {
    recorder.close();
    await policy.close?.();
  }
}

/** Loads a playbook by id and enforces draft-approval and optional production read-only gates. */
export function loadCheckedPlaybook(
  id: string,
  options: { allowDraft?: boolean; draftMessage: string; production?: boolean },
): Playbook {
  const pb = loadPlaybook(id);
  if (!pb) throw new CliExit(notFoundMessage("Playbook", id));
  if (pb.status !== "approved" && !options.allowDraft) {
    throw new CliExit(options.draftMessage.replace("{id}", pb.id));
  }
  if (options.production && pb.mode !== "read_only") {
    throw new CliExit(`Playbook "${pb.id}" is not read_only and is refused with production=true.`);
  }
  return pb;
}

export function getHooks(override?: Hooks): Hooks {
  return override ?? getContext().hooks;
}
