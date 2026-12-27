/** What every command shares: exit codes, CliExit, the test seams, and what a command prints. */

import type { Browser } from "../browser/index.ts";
import type { HelperPolicy, Policy, Verdict } from "../core/types.ts";
import type { StorageState } from "../storage/auth.ts";
import type * as session from "../storage/session.ts";

export const OK = 0;

export const FAILED = 1;

export const UNCERTAIN = 4;

export const BUDGET = 5;

/** `check`: at least one expectation failed. */
export const CHECK_FAIL = 6;

/** `check`: none failed, but at least one could not be judged. */
export const CHECK_INCONCLUSIVE = 7;

/** `extract`: the data is there but incomplete (a missing column, a part of the page that cannot be read). */
export const EXTRACT_PARTIAL = 8;

/** What a command needs to stop with a message, on stderr with exit code 1. */
export class CliExit extends Error {
  override name = "CliExit";
}

type PolicyFactory = (options?: { signal?: AbortSignal }) => Policy & { close?(): Promise<void> };
export type HelperFactory = (options?: { signal?: AbortSignal }) => HelperPolicy | null;

const unsetPolicy: PolicyFactory = () => {
  throw new Error("JevPolicy is not loaded");
};

const unsetHelper: HelperFactory = () => null;

/** What tests replace: Jev, Helper, and how Chrome starts. */
export const deps = {
  policy: unsetPolicy,
  helper: unsetHelper,
  startChrome: async (...args: Parameters<typeof session.startChrome>) =>
    (await import("../storage/session.ts")).startChrome(...args),
};

/** Registers the real JevPolicy factory once a module that needs Jev is loaded (keeps `wiz-browser mcp` lean). */
export function initDefaultPolicy(factory: PolicyFactory): void {
  if (deps.policy === unsetPolicy) deps.policy = factory;
}

/** Registers the default HelperPolicy factory once runtime loads (never overwrites a test stub). */
export function initDefaultHelper(factory: HelperFactory): void {
  if (deps.helper === unsetHelper) deps.helper = factory;
}

/**
 * What a caller outside the CLI may add. The research wrapper (research/wiz-browser.ts) labels a run with its
 * task and verifies it at finish; the shipped CLI passes none.
 */
export interface Hooks {
  /** Recorded as the run's task and used to name its log. */
  task?: string;
  /** Custom run log path supplied by a research wrapper (overrides defaultLog without mutating env). */
  log?: string;
  /** Runs after Chrome starts and before HAR recording and start URL navigation (research only). Returning a StorageState restores it into the session context before opening the start URL. */
  beforeStart?: (chromeState: session.State, sessionId?: string) => Promise<StorageState | undefined>;
  /** Extra metadata persisted in session state by a research wrapper. */
  meta?: Record<string, unknown>;
  /** Checks the final page before Chrome closes. */
  verify?: (browser: Browser, state: session.State) => Promise<Verdict>;
  /** The HAR leaves static files out (research: the evaluator never reads them). */
  harSkipStatic?: boolean;
  /** When true, verify() still writes run_end.verified to the log, but verified is omitted from SessionResult. */
  hideVerified?: boolean;
}

export interface Context {
  out: string[];
  err: (text: string) => void;
  log: string | null;
  hooks: Hooks;
}

let context: Context = { out: [], err: () => {}, log: null, hooks: {} };

export function print(text = ""): void {
  context.out.push(`${text}\n`);
}

/** The context of the command running now. Replaced for each call of main. */
export function getContext(): Context {
  return context;
}

export function setContext(next: Context): void {
  context = next;
}
