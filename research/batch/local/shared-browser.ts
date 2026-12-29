/**
 * Shared local Chrome for research batches (`--shared-browser`): starts one headless Chrome over CDP for the batch
 * and writes each run's `$WIZ_BROWSER_HOME/browsers.json` so sessions attach with `browser.newContext()` instead of
 * spawning one Chrome per task. Research only; not shipped.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { sleep } from "../../../src/core/format.ts";
import { shellProbe } from "../../../src/engines/headless-shell.ts";
import { alive, exited, terminateProcessGroup } from "../../../src/engines/process.ts";
import { resolveEngine } from "../../../src/service/runtime.ts";

export const SHARED_BROWSER_NAME = "shared-browser";
const DEFAULT_STARTUP_MS = 15_000;
const DIR_PREFIX = "wiz-browser-shared-";
const PORT_FILE = "DevToolsActivePort";

export interface SharedBrowser {
  url: string;
  pid: number;
  engine: "chrome" | "headless-shell";
  stop(): Promise<void>;
}

const live = new Map<string, number>();

function removeProfileDir(dir: string): void {
  live.delete(dir);
  if (resolve(dir).startsWith(`${resolve(tmpdir())}${sep}${DIR_PREFIX}`)) {
    rmSync(dir, { recursive: true, force: true });
  }
}

let exitHookRegistered = false;

function registerExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const [dir, pid] of live) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // Already exited.
      }
      removeProfileDir(dir);
    }
  });
}

async function waitForPort(child: ChildProcess, dir: string, startupMs: number): Promise<number> {
  const file = join(dir, PORT_FILE);
  const deadline = Date.now() + startupMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null || (child.pid && !alive(child.pid))) {
      throw new Error("Shared browser exited before opening a debugging port");
    }
    if (existsSync(file)) {
      const firstLine = readFileSync(file, "utf8").split(/\r?\n/)[0]?.trim() ?? "";
      const port = Number.parseInt(firstLine, 10);
      if (Number.isInteger(port) && port > 0) return port;
    }
    await sleep(50);
  }
  throw new Error(`Shared browser did not open a debugging port within ${startupMs}ms`);
}

async function waitForCdp(url: string, startupMs: number): Promise<void> {
  const deadline = Date.now() + startupMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(500, deadline - Date.now());
    try {
      const response = await fetch(`${url}/json/version`, { signal: AbortSignal.timeout(Math.min(5000, remaining)) });
      if (response.ok) return;
    } catch {
      // Still starting.
    }
    await sleep(50);
  }
  throw new Error(`Shared browser CDP endpoint did not respond within ${startupMs}ms`);
}

/** Resolves which built-in browser binary matches the batch's normal default, so sharing is a single-variable change. */
function defaultSharedEngine(): "chrome" | "headless-shell" {
  const resolved = resolveEngine({});
  if (resolved === "headless-shell") return "headless-shell";
  if (resolved === "chrome") return "chrome";
  throw new Error(`--shared-browser only supports chrome or headless-shell (resolved default: ${resolved})`);
}

/**
 * Starts one headless browser (`headless-shell` or `chrome`, matching the batch's default engine) with a disposable
 * user-data-dir on a free loopback debugging port. The returned `stop()` is idempotent and tears down the entire
 * process group plus its temp folder.
 */
export async function startSharedChrome(options?: {
  engine?: "chrome" | "headless-shell";
  command?: string;
  startupMs?: number;
  extraArgs?: string[];
}): Promise<SharedBrowser> {
  const engine = options?.engine ?? defaultSharedEngine();
  const isShell = engine === "headless-shell";
  const command = options?.command ?? (isShell ? shellProbe.binary() : "google-chrome");
  if (!command) throw new Error("chrome-headless-shell was not found (set WIZ_BROWSER_HEADLESS_SHELL)");
  const startupMs = options?.startupMs ?? DEFAULT_STARTUP_MS;
  const dir = mkdtempSync(join(tmpdir(), DIR_PREFIX));
  const args = [
    ...(isShell ? [] : ["--headless=new"]),
    "--remote-debugging-port=0",
    `--user-data-dir=${dir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-crash-restore-bubble",
    isShell ? "--window-size=1120,780" : "--window-size=1120,867",
    ...(options?.extraArgs ?? []),
    "about:blank",
  ];
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  const pid = child.pid;
  if (!pid) {
    removeProfileDir(dir);
    throw new Error(`Failed to spawn ${command}`);
  }
  live.set(dir, pid);
  registerExitHook();

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await terminateProcessGroup(pid, 3000).catch(() => {});
    await exited(pid, 2000).catch(() => {});
    removeProfileDir(dir);
  };

  try {
    const start = Date.now();
    const port = await waitForPort(child, dir, startupMs);
    const url = `http://127.0.0.1:${port}`;
    await waitForCdp(url, Math.max(1000, startupMs - (Date.now() - start)));
    return { url, pid, engine, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/**
 * `browsers.json` pointing sessions to the batch's shared browser over plain `type: "local"` + `url`,
 * which preserves `files`, `downloads`, `allowed_domains`, and `sameHost` while using `browser.newContext()` per session.
 */
export function sharedBrowserConfig(url: string) {
  return {
    default: SHARED_BROWSER_NAME,
    browsers: {
      [SHARED_BROWSER_NAME]: {
        type: "local",
        command: "google-chrome",
        url,
        allowed_domains: true,
      },
    },
  };
}

export function writeSharedBrowserConfig(home: string, url: string): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "browsers.json"), `${JSON.stringify(sharedBrowserConfig(url), null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}
