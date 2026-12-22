/**
 * Where a session's result files go: a temporary folder of its own, private to the user and removed when the session
 * is closed. The files hold page content, so they stay out of the project and out of the run records.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { State } from "./state.ts";

const PREFIX = "wiz-browser-results-";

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
