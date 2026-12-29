/** Small readers and run-home helpers the batch pieces share. */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Json } from "./types.ts";

/** The entries of a folder; none when it is missing or is a file. */
export const list = (dir: string): string[] =>
  statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(dir) : [];

export function jsonLines(file: string): Json[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        return line ? [JSON.parse(line)] : [];
      } catch {
        return []; // A line still being written.
      }
    });
}

/** Copies the caller's user-level aux.json into the run's isolated WIZ_BROWSER_HOME when present. */
export function prepareAuxConfig(home: string, env: NodeJS.ProcessEnv): void {
  const baseHome = env.HOME || homedir();
  const rawUserHome = env.WIZ_BROWSER_HOME?.trim();
  const userHome = rawUserHome
    ? resolve(
        rawUserHome === "~"
          ? baseHome
          : rawUserHome.startsWith("~/")
            ? join(baseHome, rawUserHome.slice(2))
            : rawUserHome,
      )
    : join(baseHome, ".wiz-browser");
  const source = join(userHome, "aux.json");
  if (!existsSync(source)) return;
  writeFileSync(join(home, "aux.json"), readFileSync(source), { mode: 0o600 });
}
