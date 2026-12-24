/** Pi: started through acpx's own pi-acp, with the guard given as an extension that its command loads. */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { jsonLines, list } from "../../shared.ts";
import type { AgentAdapter, RunFile, TaskGuard, UsageCounts } from "../../types.ts";
import { denyRules } from "../rules.ts";
import { guardScript, plainIsolation, quote, RULES } from "../shared.ts";

const PI_COMMAND = ".wiz-browser-guard/pi";

/** Pi's configured startup model (`provider/model`) from its settings, for the child sessions; null when Pi names none. */
export function piDefaultModel(env: Record<string, string | undefined> = process.env): string | null {
  const dir = env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  try {
    const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
    const { defaultProvider: provider, defaultModel: model } = settings ?? {};
    return typeof provider === "string" && provider && typeof model === "string" && model
      ? `${provider}/${model}`
      : null;
  } catch {
    return null;
  }
}

/**
 * Sums the per-reply token usage Pi records in its session files, which pi-acp's prompt result omits.
 * Only the usage numbers are read. Pi's reasoning tokens are part of its output, so `totalTokens`
 * stays Pi's own per-reply sum rather than the sum of the mapped keys.
 */
function piSessionUsage(sessionId: string | null, env: Record<string, string | undefined>): UsageCounts | null {
  if (!sessionId) return null;
  const dir = env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  const sessions = join(dir, "sessions");
  try {
    const file = list(sessions)
      .flatMap((part) => list(join(sessions, part)).map((name) => join(sessions, part, name)))
      .find((path) => path.endsWith(`_${sessionId}.jsonl`));
    if (!file) return null;
    const total: UsageCounts = {};
    const add = (key: string, value: unknown) => {
      if (typeof value === "number") total[key] = (total[key] ?? 0) + value;
    };
    for (const entry of jsonLines(file)) {
      const usage = entry?.message?.usage;
      if (!usage || typeof usage !== "object") continue;
      add("inputTokens", usage.input);
      add("outputTokens", usage.output);
      add("cachedReadTokens", usage.cacheRead);
      add("cachedWriteTokens", usage.cacheWrite);
      add("thoughtTokens", usage.reasoning);
      add(
        "totalTokens",
        usage.totalTokens ??
          [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].reduce<number>(
            (sum, value) => sum + (typeof value === "number" ? value : 0),
            0,
          ),
      );
    }
    return Object.keys(total).length > 0 ? total : null;
  } catch {
    return null;
  }
}

/**
 * Pi loads an extension named with `-e`, and pi-acp starts the pi that PI_ACP_PI_COMMAND names with its own arguments.
 * That command is a script of the run that adds `-e` and the rules' path.
 */
function guardFiles(guard: TaskGuard): RunFile[] {
  const script = [
    "#!/bin/sh",
    'here=$(dirname "$0")',
    `WIZ_BROWSER_GUARD="$here/rules.json" exec pi -e ${quote(guardScript("pi"))} "$@"`,
    "",
  ].join("\n");
  return [
    { path: RULES, text: JSON.stringify(denyRules(guard)) },
    { path: PI_COMMAND, text: script, executable: true },
  ];
}

// `confirmed` is false: pi-acp's range is the one acpx 0.24.0 carries, and pi is not run on the research machine.
export const pi: AgentAdapter = {
  name: "pi",
  // No default of our own: callerModel names the model Pi itself is configured to start with, so a run records (and passes) the same one.
  defaultModel: null,
  callerModel: (deps) => deps.piDefaultModel(),
  usageFromSession: (sessionId, env) => piSessionUsage(sessionId, env),
  confirmed: false,
  mcp: "acpx",
  profile: () => "full",
  launch: () => ({ args: ["pi"], adapter: "pi-acp@^0.0.33 (acpx's, unpinned)", pinned: false, host: null }),
  runFiles: (_dir, guard) => (guard ? guardFiles(guard) : []),
  guardEnv: (dir) => ({ PI_ACP_PI_COMMAND: join(dir, PI_COMMAND) }),
  keepEnv: ["PI_CODING_AGENT_DIR"],
  detect: {
    env: (env) => env.PI_CODING_AGENT === "true" || env.AI_AGENT === "pi",
    process: /^pi(?:-.*)?$/,
  },
  isolation: plainIsolation(
    "pi",
    "an extension (-e, through PI_ACP_PI_COMMAND) blocks the tool calls that name the answer files or other runs' records",
    "wiz-browser MCP server is pinned to the run's research wrapper via acpx --mcp-config",
  ),
};
