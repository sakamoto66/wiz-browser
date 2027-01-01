/**
 * Session listing, saved profile management, and saved login (`auth`) handlers for `browser_session`.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { recordedEntries } from "../browser/har.ts";
import { Browser } from "../browser/index.ts";
import { CliExit, deps, type Hooks } from "../commands/context.ts";
import { quote } from "../core/format.ts";
import { PROFILE_NAME, profileNames } from "../engines/chrome.ts";
import { engineFor } from "../engines/index.ts";
import { alive } from "../engines/process.ts";
import * as authStore from "../storage/auth.ts";
import { memoryEnabled, memoryUseEnabled, SiteMemory } from "../storage/memory.ts";
import * as session from "../storage/session.ts";
import { redactorForState } from "./do-log.ts";
import {
  attachDriver,
  liveDriverFor,
  registerInteractiveAbort,
  requireActiveSession,
  resolveEngine,
  runSessionOp,
  throwIfOpAborted,
  useSession,
} from "./runtime.ts";
import type { SessionInput, SessionResult } from "./types.ts";

export async function runVerifyHook(
  sid: string,
  state: session.State,
  hooks: Hooks,
): Promise<{ verified: boolean | null; evidence: unknown }> {
  if (!hooks.verify || !state.page) return { verified: null, evidence: undefined };
  let release: (() => Promise<void>) | undefined;
  try {
    const attached = await attachDriver(state, null, state.view, sid);
    release = attached.release;
    const raw = await hooks.verify(attached.driver as unknown as Browser, state);
    if (raw && typeof raw === "object" && "success" in raw) {
      return { verified: raw.success as boolean | null, evidence: (raw as { evidence?: unknown }).evidence };
    }
    return { verified: typeof raw === "boolean" ? raw : null, evidence: undefined };
  } catch (error) {
    return { verified: false, evidence: error instanceof Error ? error.message : String(error) };
  } finally {
    await release?.().catch(() => {});
  }
}

export function doneIsEvidenced(state: session.State, input: SessionInput, verified: boolean | null): boolean {
  return verified === true || !input.unconfirmed || Boolean(state.checks_passed);
}

export function keepCandidate(state: session.State, lesson: string | undefined): string | null {
  const url = state.page?.url;
  if (!lesson || !url || !memoryEnabled()) return null;
  const memory = new SiteMemory(undefined, memoryUseEnabled(), redactorForState(state));
  if (!memory.recordLesson(url, lesson)) return null;
  const { protocol, host, pathname } = new URL(url);
  return `Lesson kept as a candidate, not used yet. If the user agrees it is true: browser_playbook(action="approve", url="${protocol}//${host}${pathname}", lesson=<the same text>).`;
}

export async function finishHar(sid: string, path: string): Promise<{ entries: number; error?: string }> {
  const written = await liveDriverFor(sid)?.stopHar?.();
  return written ?? { entries: recordedEntries(path) };
}

export function handleList(): SessionResult {
  const sessions = session.active().map(([id, st]) => ({
    id,
    url: String(st.page?.url ?? st.start_url ?? ""),
    goal: String(st.plan?.goal ?? ""),
    attempt: Number(st.plan?.attempt ?? 1),
  }));
  return { action: "list", sessions };
}

/** The saved profiles of the browser asked for, else of the one a profile session would run on. */
function profilesRoot(input: SessionInput): string {
  const name = input.browser ?? resolveEngine({ chrome: input.chrome, headed: true, profile: input.name ?? "-" });
  const root = engineFor(name).profilesRoot?.();
  if (root) return root;
  if (input.browser) throw new CliExit(`Browser ${name} has no saved profile.`);
  return engineFor("chrome").profilesRoot?.() as string;
}

export function handleProfileList(input: SessionInput): SessionResult {
  return { action: "profile_list", profiles: profileNames(profilesRoot(input)) };
}

export function handleProfileDelete(input: SessionInput): SessionResult {
  if (!input.name) throw new CliExit('`name` is required for action="profile_delete".');
  const root = profilesRoot(input);
  if (!PROFILE_NAME.test(input.name)) throw new CliExit(`Invalid profile name: ${quote(input.name)}`);
  const folder = join(root, input.name);
  if (!existsSync(folder)) throw new CliExit(`Profile not found: ${input.name}`);
  // A running browser writes its sign-in out again when it ends. One that is gone no longer uses the folder.
  const user = session.active().find(([, open]) => open.saved_profile && open.profile === folder && alive(open.pid));
  if (user) throw new CliExit(`Profile "${input.name}" is in use by session "${user[0]}". Close that session first.`);
  session.deleteProfile(folder);
  return { action: "profile_delete", note: `Deleted profile "${input.name}".` };
}

export async function handleProfileLogin(input: SessionInput): Promise<SessionResult> {
  if (!input.name) throw new CliExit('`name` is required for action="profile_login".');
  let aborted = false;
  const controller = new AbortController();
  const unregisterAbort = registerInteractiveAbort(() => {
    aborted = true;
    controller.abort(new CliExit("Profile login aborted by MCP shutdown"));
  });
  let chromeState: session.State | null = null;
  try {
    chromeState = await deps.startChrome({
      headed: true,
      profile: input.name,
      engine: resolveEngine({ browser: input.browser, chrome: input.chrome, headed: true, profile: input.name }),
      signal: controller.signal,
    });
    if (aborted) throw new CliExit("Profile login aborted by MCP shutdown");
    if (input.url) {
      const b = await engineFor(chromeState.engine, chromeState.browser ?? null).attach(chromeState, input.url);
      await b.close().catch(() => {});
    }
    const deadline = Date.now() + 15 * 60_000;
    await session.waitUntilClosed(chromeState, () => aborted || Date.now() >= deadline, controller.signal);
    return {
      action: "profile_login",
      note: `Saved login profile "${input.name}". Reminder: signed-in pages (and vision screenshots) operated with this profile are sent to Jev (TypeSafe API) and any configured third-party aux/aux_vision endpoints.`,
    };
  } finally {
    unregisterAbort();
    if (chromeState) await session.stopChrome(chromeState).catch(() => {});
  }
}

export function handleAuthList(): SessionResult {
  return { action: "auth_list", auths: authStore.names() };
}

export function handleAuthDelete(input: SessionInput): SessionResult {
  if (!input.name) throw new CliExit('`name` is required for action="auth_delete".');
  if (!authStore.remove(input.name)) throw new CliExit(`Saved login not found: ${input.name}`);
  return { action: "auth_delete", note: `Deleted saved login "${input.name}".` };
}

export async function handleAuthSave(input: SessionInput): Promise<SessionResult> {
  if (!input.name) throw new CliExit('`name` is required for action="auth_save".');
  const name = input.name;
  const sid = useSession(input.session);
  return await runSessionOp(sid, async ({ signal }) => {
    const state = requireActiveSession(sid);
    const { driver, release } = await attachDriver(state, null, state.view, sid);
    try {
      throwIfOpAborted(signal);
      authStore.save(name, await driver.storageState());
      const saved = authStore.load(name);
      return {
        action: "auth_save",
        note: `Saved login "${name}" (${authStore.summary(saved)}). Never print or commit ~/.wiz-browser/state/auth files.`,
      };
    } finally {
      await release();
    }
  });
}

/** Read-only raw console/network diagnostics for local Chromium debugging. */
export async function handleDiagnostics(input: SessionInput): Promise<SessionResult> {
  if (input.what !== "console" && input.what !== "network") {
    throw new CliExit('`what` must be "console" or "network" for action="diagnostics".');
  }
  const sid = useSession(input.session);
  const what = input.what;
  return await runSessionOp(sid, async ({ signal }) => {
    const state = requireActiveSession(sid);
    const { driver, release } = await attachDriver(state, null, state.view, sid);
    try {
      throwIfOpAborted(signal);
      if (!(driver instanceof Browser)) {
        return {
          action: "diagnostics",
          session: sid,
          what,
          [what]: [],
          note: `${what} diagnostics are only available on local Chromium/Chrome sessions.`,
        };
      }
      return {
        action: "diagnostics",
        session: sid,
        what,
        ...(what === "console"
          ? { console: driver.getConsoleMessages(input.filter) }
          : { network: driver.getNetworkRequests(input.filter) }),
      };
    } finally {
      await release();
    }
  });
}
