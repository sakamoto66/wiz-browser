/** The commit a batch runs: what every executor checks before it starts a run. */

import { carried } from "./acpx.ts";
import type { Deps } from "./types.ts";

/**
 * True when a `git status --porcelain` line names a path a run's working directory carries (see `carried`).
 * The two status columns and their space are stripped by pattern, not position: a trimmed first line
 * (`M docs/x` for ` M docs/x`) keeps its path intact either way.
 */
function reachesRun(line: string, playbooks: boolean): boolean {
  const paths = line.replace(/^.{1,2}\s+/, "").split(" -> ");
  return paths.some((path) => carried(path.replace(/^"|"$/g, ""), playbooks));
}

/**
 * HEAD, refused with uncommitted or untracked files: they change the conditions and the commit does not show them.
 * A change to what a run's working directory does not carry (docs, tests, instruction files, site memory, env files)
 * cannot change them, and the same rule decides what is copied (`carried`).
 */
export function cleanCommit(deps: Deps, playbooks: boolean): string {
  const changed = deps
    .git("status", "--porcelain", "--untracked-files=all")
    .split("\n")
    .filter((line) => line && reachesRun(line, playbooks))
    .join("\n");
  if (changed) throw new Error(`Commit, stash or ignore these files first:\n${changed}`);
  return deps.git("rev-parse", "HEAD");
}
