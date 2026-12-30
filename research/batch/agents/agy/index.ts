/** Antigravity: its own ACP server (`agy acp`), with the guard given as a PreToolUse hook in the working directory. */

import { join } from "node:path";
import type { AgentAdapter, RunFile, TaskGuard } from "../../types.ts";
import { denyRules } from "../rules.ts";
import { guardScript, plainIsolation, quote, RULES } from "../shared.ts";

/**
 * Antigravity reads `<working directory>/.agents/hooks.json`; its PreToolUse hook runs from that folder and may deny a
 * call. `agy acp` takes no `--settings`, so its `permissions.deny` cannot be given here.
 */
function guardFiles(dir: string, guard: TaskGuard): RunFile[] {
  const command = `${quote(process.execPath)} ${quote(guardScript("agy"))} ${quote(join("..", RULES))}`;
  return [
    { path: RULES, text: JSON.stringify(denyRules(guard, dir)) },
    {
      path: ".agents/hooks.json",
      text: JSON.stringify({
        "wiz-browser-guard": { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command }] }] },
      }),
    },
  ];
}

// The host's own ACP server, by command: acpx's name for it does not start on the research machine.
// `--model` must be an ID in the `model` config option that `agy acp` advertises at session/new (`gemini-4-hydrogen`, not
// the model+effort IDs such as `gemini-4-hydrogen-low` in `models.availableModels`): acpx 0.24.0 rejects the latter.
// Hydrogen is the execution model (agy's Orchestrator hands its plan to it). The thinking level is a separate option
// (`thought_level`) that `--model` cannot set, so it stays at agy's own default.
export const agy: AgentAdapter = {
  name: "agy",
  defaultModel: "gemini-4-hydrogen",
  confirmed: false,
  mcp: "acpx",
  profile: () => "full",
  launch: (deps) => ({
    args: ["--agent", "agy acp"],
    adapter: "agy acp",
    pinned: false,
    host: deps.hostVersion("agy"),
  }),
  runFiles: (dir, guard) => (guard ? guardFiles(dir, guard) : []),
  keepEnv: ["ANTIGRAVITY_APP_DATA_DIR"],
  detect: {
    env: (env) => Boolean(env.ANTIGRAVITY_SOURCE_METADATA),
    process: /^(?:agy(?:\..*)?|antigravity(?:-.*)?)$/,
    lateEnv: (env) => Boolean(env.ANTIGRAVITY_AGENTAPI_EXE),
  },
  isolation: plainIsolation(
    "agy",
    "a PreToolUse hook in the run's .agents/hooks.json denies the answer files and other runs' records",
    "wiz-browser MCP server is pinned to the run's research wrapper via acpx --mcp-config",
  ),
};
