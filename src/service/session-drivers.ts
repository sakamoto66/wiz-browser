/**
 * Attaching a session to its browser driver, detaching it again, and choosing the engine a session runs on.
 */

import type { Driver } from "../browser/driver.ts";
import type { PageClosedInfo, ViewChoice } from "../browser/index.ts";
import { SessionError } from "../core/errors.ts";
import { logOnce, safeUrl } from "../core/metrics.ts";
import { loadBrowsers } from "../engines/config.ts";
import { chooseEngine, engineFor } from "../engines/index.ts";
import * as session from "../storage/session.ts";
import { redactorForState } from "./do-log.ts";
import { releaseAllUnusedPersistentLocks, releasePersistentLockIfUnused } from "./session-locks.ts";
import {
  clearSessionMarks,
  forgetAllPagesClosed,
  isPersistentMode,
  liveDrivers,
  markAllPagesClosed,
} from "./session-registry.ts";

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

/** The state of the latest call on a persistent driver, whose close listener outlives the call that attached it. */
const latestStates = new Map<string, session.State>();

export async function attachDriver(
  state: session.State,
  url: string | null = null,
  view?: ViewChoice | null,
  sid?: string,
): Promise<{ driver: Driver; release: () => Promise<void> }> {
  const id = sid ?? session.id();
  if (isPersistentMode()) latestStates.set(id, state);
  if (isPersistentMode() && liveDrivers.has(id)) {
    const existing = liveDrivers.get(id) as Driver;
    if (view !== undefined) existing.view = view;
    if (state.allowed_domains?.length && existing.guardDocuments) {
      await existing.guardDocuments(state.allowed_domains);
    }
    if (url && existing.goto) await existing.goto(url);
    return { driver: existing, release: async () => {} };
  }
  const onPageClosed = ({ url: closedUrl, remainingTabs }: PageClosedInfo) => {
    if (closedUrl === "about:blank" && remainingTabs > 0) return;
    if (remainingTabs === 0) markAllPagesClosed(id, closedUrl);
    if (typeof state.log === "string" && state.log) {
      try {
        const redactor = redactorForState(latestStates.get(id) ?? state);
        const url = safeUrl(closedUrl, redactor);
        logOnce(state.log, "page_closed", { url, remaining_tabs: remainingTabs }, redactor);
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
      isPersistentMode() && engine.capabilities.sharedContext ? true : undefined,
    )
    .catch((error: unknown) => {
      throw refusedBrowser(error, id);
    });
  if (isPersistentMode()) {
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
  latestStates.delete(id);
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
      session.clear(id, { keepLedger: true });
    }
    releasePersistentLockIfUnused(id);
  }
  clearSessionMarks();
  releaseAllUnusedPersistentLocks();
}
