/**
 * Where a session's run log and its HAR and screenshot artifacts are written.
 */

import { randomBytes } from "node:crypto";
import { chmodSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { stamp } from "../core/format.ts";
import { isDir } from "../core/fs.ts";
import * as workspace from "../core/workspace.ts";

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
