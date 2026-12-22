/**
 * Where a session's result files go: a temporary folder of its own, private to the user and removed when the session
 * is closed. The files hold page content, so they stay out of the project and out of the run records.
 */

import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { State } from "./state.ts";

const PREFIX = "wiz-browser-results-";
/** How long a folder no open session names is kept: a process that was killed cannot remove its own. */
const LEFT_OVER_MS = 24 * 60 * 60 * 1000;

/** The session's folder, made on first use. The caller saves the state. */
export function resultDir(state: State): string {
  if (typeof state.result_dir !== "string" || !existsSync(state.result_dir)) {
    state.result_dir = mkdtempSync(join(tmpdir(), PREFIX));
  }
  return state.result_dir;
}

/** Removes the session's folder. Only a folder made here is removed, whatever the state file says. */
export function removeResultDir(state: State): void {
  const dir = state.result_dir;
  if (typeof dir !== "string") return;
  if (dirname(resolve(dir)) !== resolve(tmpdir()) || !basename(dir).startsWith(PREFIX)) return;
  rmSync(dir, { recursive: true, force: true });
}

/**
 * Removes this user's result folders that are old and that no open session names: what a killed process left behind.
 * Links are not followed, and a folder that cannot be removed is left.
 */
export function sweepResultDirs(inUse: State[], now = Date.now()): void {
  const used = new Set(inUse.map((state) => state.result_dir));
  const uid = process.getuid?.();
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(PREFIX)) continue;
    const dir = join(tmpdir(), name);
    try {
      const found = lstatSync(dir);
      if (!found.isDirectory() || (uid !== undefined && found.uid !== uid)) continue;
      if (used.has(dir) || now - found.mtimeMs < LEFT_OVER_MS) continue;
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Gone meanwhile, or not ours to remove.
    }
  }
}
