/** One `hostless` browser_do and its close, the way the shipped server runs them, for the research runners. */

import { copyFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hooks } from "../../src/commands/context.ts";
import { describeError } from "../../src/core/format.ts";
import { summarize } from "../../src/core/metrics.ts";
import type { ModelCall } from "../../src/core/types.ts";
import { home as userHome } from "../../src/core/workspace.ts";
import { HOSTLESS_FILE } from "../../src/policies/helper-config.ts";
import { executeDo } from "../../src/service/do.ts";
import { enablePersistentMode } from "../../src/service/index.ts";
import { executeSession } from "../../src/service/session.ts";
import type { DoInput, DoResult } from "../../src/service/types.ts";

/** The hostless.toml a measurement runs with; default: the user's. */
const HOSTLESS_CONFIG = "WIZ_BROWSER_RESEARCH_HOSTLESS";

/**
 * Sets the process up as the MCP server's session process: connections are kept between calls, so a session on a
 * shared browser has a context of its own. Also keeps what the user and the checkout have learned (memory, playbooks)
 * out of the run, and changes the cwd.
 */
export function isolate(): void {
  enablePersistentMode(true);
  const given = process.env[HOSTLESS_CONFIG] || join(userHome(), HOSTLESS_FILE);
  const home = mkdtempSync(join(tmpdir(), "wiz-hostless-"));
  if (existsSync(given)) copyFileSync(given, join(home, HOSTLESS_FILE));
  process.env.WIZ_BROWSER_HOME = home;
  process.env.WIZ_BROWSER_MEMORY = "0";
  process.chdir(home);
}

export async function runHostless(input: DoInput, hooks: Hooks & { log: string }) {
  const started = performance.now();
  let done: DoResult | null = null;
  let detail: string | null = null;
  let verified = false;
  try {
    done = await executeDo({ ...input, hostless: true }, hooks);
    detail = done.needs?.why ?? null;
  } catch (error) {
    detail = describeError(error);
  }
  try {
    const status = done?.status === "done" ? "done" : "abandoned";
    const closed = await executeSession({ action: "close", status, unconfirmed: true }, hooks);
    verified = closed.verified === true;
  } catch (error) {
    detail ??= describeError(error);
  }
  // A call that failed before the session opened has no log.
  const calls = (existsSync(hooks.log) ? readFileSync(hooks.log, "utf8") : "")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((e) => e.type === "call") as ModelCall[];
  return {
    verified,
    outcome: done?.status ?? "error",
    detail,
    answer: done?.answer,
    extracted: done?.extracted ?? null,
    seconds: Math.round((performance.now() - started) / 100) / 10,
    ...summarize(calls),
  };
}
