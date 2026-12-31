/**
 * A browser a command serves over CDP (a binary such as Lightpanda, or `docker run`). The command runs on its own
 * until the session stops; the MCP server holds the connection, because some of these drop their pages when a CDP
 * connection ends. It has a window or a saved profile only when its definition says how to ask for them.
 *
 * A definition that uses {windows_data_dir} runs a browser on the Windows side of a WSL host: its folders are under
 * %LOCALAPPDATA%, it cannot read or write this side's paths, and only CDP can close it. Its {port} is 0: a port this
 * side has just bound is refused there, so it takes one itself and writes it into its folder (DevToolsActivePort, as
 * Chromium does). That port is on the Windows loopback, reachable only with mirrored networking; not checked here.
 */

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { closeBrowserViaCdp } from "../browser/connect.ts";
import type { DownloadStaging } from "../browser/downloads.ts";
import { DEFAULT_VIEWPORT, type Viewport } from "../browser/index.ts";
import { SessionError } from "../core/errors.ts";
import { quote, sleepAbortable } from "../core/format.ts";
import { stateHome } from "../core/workspace.ts";
import type { State } from "../storage/state.ts";
import { type Address, attachServed, untilServing } from "./attach.ts";
import { PROFILE_NAME } from "./chrome.ts";
import { browserEnv, expand, type LocalDef } from "./config.ts";
import { shellProbe } from "./headless-shell.ts";
import { childExited, children, exited, freePort, isFile, terminateProcessGroup, which } from "./process.ts";
import { type Engine, rejectWindowAndProfile, type StartOptions } from "./types.ts";
import { browserUrl, probes, windowsLocalAppData } from "./windows-host.ts";

const WINDOWS_DATA_DIR = "{windows_data_dir}";

/** Whether the browser is on the Windows side of the host. */
function onWindows(def: LocalDef): boolean {
  return [...(def.args ?? []), ...(def.profile?.args ?? [])].some((arg) => arg.includes(WINDOWS_DATA_DIR));
}

/** Whether `url` names a browser already running, that every session connects to: nothing in it is made for a session. */
function servedElsewhere(def: LocalDef): boolean {
  return Boolean(def.url) && !/\{(port|id)\}/.test(def.url ?? "") && !onWindows(def);
}

/** What one session's command is given: its port, a name of its own, and what the browser is to show. */
interface Instance {
  port: number;
  id: string;
}

/** What the run asked for: a saved profile's folder, a window and a page size; and where its data goes. */
export interface Asked {
  folder?: string;
  headed?: boolean;
  viewport?: Viewport;
  /** {data_dir}: the saved profile's folder, or a temporary one. */
  dataDir?: string;
}

/**
 * `${VAR}` and then {port}, {id}, {cwd} (where uploads come from, which a container has to mount), {data_dir},
 * {windows_data_dir} (the same folder as Windows names it), {width}, {height} and {height+N} (a window with N pixels
 * of browser UI).
 */
function fill(value: string, env: NodeJS.ProcessEnv, instance: Instance, asked: Asked): string {
  const { width, height } = asked.viewport ?? DEFAULT_VIEWPORT;
  const windowsDataDir = () => (asked.dataDir ? probes.toWindows(asked.dataDir) : "");
  return expand(value, env)
    .replaceAll(WINDOWS_DATA_DIR, windowsDataDir)
    .replaceAll("{port}", String(instance.port))
    .replaceAll("{id}", instance.id)
    .replaceAll("{cwd}", process.cwd())
    .replaceAll("{data_dir}", asked.dataDir ?? "")
    .replaceAll("{width}", String(width))
    .replace(/\{height(?:\+(\d+))?\}/g, (_match, added: string | undefined) => String(height + Number(added ?? 0)));
}

/** `args` with the profile and window arguments where `{profile_args}` and `{headed_args}` stand, else at the end. */
function withAsked(def: LocalDef, asked: Asked): string[] {
  const folder = asked.folder;
  const extra = new Map([
    ["{profile_args}", folder ? (def.profile?.args ?? []).map((arg) => arg.replaceAll("{profile}", folder)) : []],
    ["{headed_args}", asked.headed ? (def.headed?.args ?? []) : (def.headless?.args ?? [])],
  ]);
  const args = def.args ?? [];
  const placed = args.flatMap((arg) => extra.get(arg) ?? [arg]);
  const rest = [...extra].flatMap(([marker, added]) => (args.includes(marker) ? [] : added));
  return [...placed, ...rest];
}

export function localCommand(def: LocalDef, instance: Instance, asked: Asked = {}) {
  const env = browserEnv(def);
  const filled = (value: string) => fill(value, env, instance, asked);
  return {
    env,
    command: filled(def.command),
    args: withAsked(def, asked).map(filled),
    /** null: the Chrome-style debugging port. */
    url: def.url ? filled(def.url) : null,
    stop: def.stop ? { command: filled(def.stop.command), args: (def.stop.args ?? []).map(filled) } : null,
  };
}

/** Where wiz-browser keeps its folders: this side's state, or %LOCALAPPDATA% for a Windows browser. */
function dataHome(def: LocalDef): string {
  return onWindows(def) ? join(windowsLocalAppData(), "wiz-browser") : stateHome();
}

/** Saved profiles of one browser: the built-in Chrome's folder, or one of the browser's own. */
function profilesRoot(name: string, def: LocalDef): string {
  return join(dataHome(def), ...(def.profile?.folder ? [def.profile.folder] : ["browser-profiles", name]));
}

function profileFolder(name: string, def: LocalDef, profile: string): string {
  if (!PROFILE_NAME.test(profile)) throw new SessionError(`Invalid profile name: ${quote(profile)}`);
  const folder = join(profilesRoot(name, def), profile);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  return folder;
}

function temporaryFolder(def: LocalDef): string {
  const parent = onWindows(def) ? join(dataHome(def), "tmp") : tmpdir();
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(join(parent, "wiz-browser-"));
}

const PORT_FILE = "DevToolsActivePort";

/** The port a Windows browser took, once it has written it. 0: it exited or the time ran out without one. */
async function chosenPort(folder: string, pid: number, startupMs: number, signal?: AbortSignal): Promise<number> {
  const file = join(folder, PORT_FILE);
  const deadline = performance.now() + startupMs;
  while (performance.now() < deadline && !signal?.aborted && childExited(pid) !== true) {
    const port = isFile(file) ? Number.parseInt(readFileSync(file, "utf8"), 10) : 0;
    if (port > 0) return port;
    await sleepAbortable(50, signal);
  }
  return 0;
}

/** The command's executable, `filled` in. {headless-shell} and {windows-chrome} stand for the ones found on this machine. */
function executable(command: string, filled: string): string {
  if (command === "{headless-shell}") {
    const found = shellProbe.binary();
    if (!found) throw new SessionError("chrome-headless-shell was not found (set WIZ_BROWSER_HEADLESS_SHELL)");
    return found;
  }
  if (command === "{windows-chrome}") {
    const found = probes.windowsChrome();
    if (!found) throw new SessionError("chrome.exe was not found on Windows");
    return found;
  }
  if (!isFile(filled) && !which(filled)) throw new SessionError(`${command} was not found on PATH`);
  return filled;
}

/** A session saved without its instance (by an earlier version) has only the port. */
function instanceOf(state: State): Instance {
  return state.instance ?? { port: state.port, id: "" };
}

/** Where the session's browser answers: the definition's `url`, or the Chrome-style debugging port. */
function addressOf(def: LocalDef, instance: Instance, asked: Asked): Address {
  const url = def.url ? fill(def.url, browserEnv(def), instance, asked) : `http://127.0.0.1:${instance.port}`;
  return { url, headers: {} };
}

/** The same, for a session that has started. */
function addressOfSession(def: LocalDef, state: State): Address {
  return addressOf(def, instanceOf(state), { viewport: state.viewport, dataDir: state.profile });
}

/** Lets the browser write its profile out before it is killed. A browser that is gone already is not an error. */
async function closeBrowser(address: Address, pid: number): Promise<void> {
  // Plain CDP still answers while a tab never loads, where a fresh Playwright connection would time out
  // and leave a Windows-side browser running past the session's end.
  if (await closeBrowserViaCdp(address).catch(() => false)) {
    await exited(pid, 10_000).catch(() => {});
    return;
  }
  try {
    const browser = await chromium.connectOverCDP(address.url, { timeout: 5000 });
    const cdp = await browser.newBrowserCDPSession();
    await cdp.send("Browser.close").catch(() => {});
    await browser.close().catch(() => {});
    await exited(pid, 10_000); // Let it finish writing first.
  } catch {
    // The window was closed by a person, or the browser is gone.
  }
}

/** A Windows browser cannot write into our download directory: it saves into its own folder, which we can read. */
function stagingOf(state: State): DownloadStaging | null {
  if (!state.download_dir || !state.profile) return null;
  const here = join(state.profile, "wiz-browser-downloads");
  return { here, there: probes.toWindows(here) };
}

/** Failing to stop is not an error: the thing may be gone already. */
async function runStop(def: LocalDef, instance: Instance, asked: Asked): Promise<void> {
  if (!def.stop) return;
  try {
    const { stop, env } = localCommand(def, instance, asked);
    if (!stop) return;
    await new Promise<void>((resolve) => {
      execFile(stop.command, stop.args, { env, timeout: 30_000 }, () => resolve());
    });
  } catch {
    // A variable it needs is not set here.
  }
}

/** A temporary folder is only tidying: it may not fail a call that has done what it was asked to. */
function removeFolder(folder: string): void {
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Left behind in the temporary folder.
  }
}

/** `label` is given for a built-in, whose definition is the package's and is not kept in the session state. */
export function localEngine(name: string, def: LocalDef, label?: string): Engine {
  const windows = onWindows(def);
  const requireWsl = () => {
    if (windows && !probes.onWsl()) throw new SessionError(`Cannot use ${label ?? name}: not running on WSL`);
  };
  return {
    id: name,
    label: label ?? name,
    ...(windows ? { windows: true } : {}),
    ...(def.profile
      ? {
          profilesRoot: () => {
            requireWsl();
            return profilesRoot(name, def);
          },
        }
      : {}),
    capabilities: {
      // Whether this browser can really do these is what `doctor --browser` tries.
      files: true,
      downloads: true,
      allowedDomains: def.allowed_domains ?? false,
      ...(servedElsewhere(def) && !def.compat ? { sharedContext: true } : {}),
    },
    async start(options: StartOptions): Promise<State> {
      requireWsl();
      rejectWindowAndProfile(label ?? name, {
        headed: options.headed && !def.headed,
        profile: def.profile ? null : options.profile,
      });
      if (options.signal?.aborted) throw new SessionError(`${label ?? name} startup aborted`);
      if (servedElsewhere(def) && !options.profile && !options.headed) {
        // A Chrome started elsewhere, serving every session: they share it, each in its own context.
        const sharedViewport = options.viewport ?? DEFAULT_VIEWPORT;
        await untilServing(label ?? name, addressOf(def, { port: 0, id: "" }, { viewport: sharedViewport }), {
          startupMs: Math.max(options.startupMs, def.startup_ms ?? 0),
          signal: options.signal,
        });
        return {
          profile: "",
          saved_profile: null,
          chrome: "linux",
          ...(label && name === "chrome" ? {} : { engine: name }),
          headed: false,
          viewport: { width: sharedViewport.width, height: sharedViewport.height },
          ...(label ? {} : { browser: def }),
        };
      }
      const instance: Instance = { port: windows ? 0 : await freePort(), id: randomBytes(4).toString("hex") };
      const viewport = options.viewport ?? DEFAULT_VIEWPORT;
      const saved = options.profile ? profileFolder(name, def, options.profile) : null;
      const temporary = !saved && (windows || def.args?.some((arg) => arg.includes("{data_dir}")));
      const dataDir = saved ?? (temporary ? temporaryFolder(def) : "");
      const asked: Asked = {
        ...(saved ? { folder: saved } : {}),
        ...(options.headed ? { headed: true } : {}),
        viewport,
        dataDir,
      };
      const discard = () => {
        if (temporary) removeFolder(dataDir);
      };
      if (windows) rmSync(join(dataDir, PORT_FILE), { force: true }); // A saved profile keeps the last one.
      let pid: number;
      try {
        const { command, args, env } = localCommand(def, instance, asked);
        const child = spawn(executable(def.command, command), args, {
          detached: true, // Its own process group, so it stops as a group.
          stdio: "ignore",
          env,
          ...(windows ? { cwd: "/mnt/c" } : {}), // A Windows program cannot start in a folder of this side.
        });
        child.on("error", () => {});
        child.unref();
        // spawn reports a failure (such as a missing program) as an error event, and leaves no pid.
        if (child.pid === undefined) throw new SessionError(`${label ?? name} could not be started.`);
        pid = child.pid;
        children.set(pid, child);
      } catch (error) {
        discard();
        throw error;
      }
      try {
        const startupMs = Math.max(options.startupMs, def.startup_ms ?? 0);
        if (windows) instance.port = await chosenPort(dataDir, pid, startupMs, options.signal);
        await untilServing(label ?? name, addressOf(def, instance, asked), {
          // A Windows browser that gave no port is not waited for a second time.
          startupMs: windows && !instance.port ? 0 : startupMs,
          signal: options.signal,
          dead: () => childExited(pid) === true,
        });
      } catch (error) {
        const exitedAtOnce = childExited(pid) === true;
        if (windows) await closeBrowser(addressOf(def, instance, asked), pid);
        await terminateProcessGroup(pid);
        await runStop(def, instance, asked);
        discard();
        if (options.profile && exitedAtOnce) {
          throw new SessionError(
            `${label ?? name} exited at once. Is profile ${quote(options.profile)} open in another window?`,
          );
        }
        throw error;
      }
      return {
        pid,
        port: instance.port,
        profile: dataDir,
        saved_profile: options.profile,
        chrome: windows ? "windows" : "linux",
        ...(label && name === "chrome" ? {} : { engine: name }),
        headed: options.headed,
        viewport: { width: viewport.width, height: viewport.height },
        ...(label ? {} : { browser: def }),
        instance,
      };
    },
    async stop(state: State): Promise<void> {
      if (def.url && !state.pid && !state.saved_profile) return; // Shared endpoint: started elsewhere.
      // The pid of a Windows browser is only the WSL proxy: it closes over CDP.
      if (state.saved_profile || windows) {
        try {
          await closeBrowser(addressOfSession(def, state), state.pid);
        } catch {
          // A variable the address needs is not set here: the process is still ended below.
        }
      }
      await terminateProcessGroup(state.pid, windows ? 5000 : undefined);
      await runStop(def, instanceOf(state), { dataDir: state.profile, viewport: state.viewport });
      if (!state.saved_profile && state.profile) removeFolder(state.profile);
    },
    attach: (state, url, view, onStuckTabsClosed, onPageClosed, sessionId, rememberTab, sharedContext) =>
      attachServed(
        {
          address: addressOfSession(def, state),
          ...(def.url && !state.pid ? { shared: true } : {}),
          compat: def.compat ?? false,
          dedupe: def.dedupe_targets ?? false,
          // Uploads go as paths: some browsers cannot be given a file's contents (Obscura 0.2.8). A Windows browser
          // cannot read this side's paths, so it is given the contents.
          sameHost: !windows,
          ...(windows ? { downloadStaging: stagingOf(state) } : {}),
        },
        {
          state,
          url: url && windows ? browserUrl(url, "windows") : url,
          view,
          onStuckTabsClosed,
          onPageClosed,
          sessionId,
          rememberTab,
          sharedContext,
        },
      ),
  };
}
