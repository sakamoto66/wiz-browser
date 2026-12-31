/** Whether a lock file whose content is its holder's pid was left behind, for the locks of the research tools. */

import { readFileSync, statSync } from "node:fs";
import { alive } from "../../src/engines/process.ts";

/** A holder writes its pid right after it creates the file; one that is empty for longer than this died in between. */
const EMPTY_MS = 2_000;

/**
 * False for a lock that is gone or still empty: another process has just released or taken it, and removing the file
 * then would take away the lock of whoever holds it now.
 */
export function lockAbandoned(path: string): boolean {
  try {
    const pid = Number.parseInt(readFileSync(path, "utf8"), 10);
    if (Number.isInteger(pid) && pid > 0) return !alive(pid);
    return Date.now() - statSync(path).mtimeMs > EMPTY_MS;
  } catch {
    return false;
  }
}
