/**
 * The research web server's state file and its lock: the server's pid and port, and the leases that keep it running.
 * Shared by the CLI processes that start, stop and lease the server.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const HEALTH_PATH = "/__wiz-browser/health";

export interface ResearchWebState {
  pid: number;
  port: number;
  base: string;
  root: string;
  manual: boolean;
  leases: number;
}

export function statePath(root: string): string {
  return join(root, "runs", "research-web", "server.json");
}

export function readState(root: string): ResearchWebState | null {
  const file = statePath(root);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as ResearchWebState;
  } catch {
    return null;
  }
}

export function writeState(root: string, state: ResearchWebState): void {
  const file = statePath(root);
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state)}\n`);
  renameSync(temporary, file);
}

export function removeState(root: string, pid: number): void {
  const file = statePath(root);
  try {
    if ((JSON.parse(readFileSync(file, "utf8")) as ResearchWebState).pid === pid) rmSync(file);
  } catch {
    // Already gone or being replaced.
  }
}

export async function running(state: ResearchWebState | null, root: string): Promise<boolean> {
  if (!state || state.root !== resolve(root) || !Number.isInteger(state.pid) || !Number.isInteger(state.port))
    return false;
  try {
    const response = await fetch(`${state.base}${HEALTH_PATH}`, { signal: AbortSignal.timeout(500) });
    if (!response.ok) return false;
    const health = (await response.json()) as { ok?: boolean; pid?: number; root?: string };
    return health.ok === true && health.pid === state.pid && health.root === resolve(root);
  } catch {
    return false;
  }
}

/** Serializes state changes from separate CLI processes. A lock left by a dead process is replaceable. */
export async function withStateLock<T>(root: string, action: () => Promise<T>): Promise<T> {
  const directory = join(root, "runs", "research-web");
  mkdirSync(directory, { recursive: true });
  const lock = join(directory, "lock");
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      writeFileSync(lock, String(process.pid), { flag: "wx" });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let holder: number | null = null;
      try {
        holder = Number(readFileSync(lock, "utf8"));
      } catch {
        // The holder removed the lock between the failed create and this read.
      }
      let holderAlive = false;
      if (holder !== null && Number.isInteger(holder) && holder > 0) {
        try {
          process.kill(holder, 0);
          holderAlive = true;
        } catch (error) {
          holderAlive = (error as NodeJS.ErrnoException).code !== "ESRCH";
        }
      }
      if (!holderAlive) rmSync(lock, { force: true });
      if (Date.now() > deadline) throw new Error("Timed out waiting for the research web server lock");
      await delay(25);
    }
  }
  try {
    return await action();
  } finally {
    rmSync(lock, { force: true });
  }
}
