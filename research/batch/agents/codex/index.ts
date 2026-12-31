/**
 * Codex: started through its acpx adapter in its `agent-full-access` mode, with the guard given as a PreToolUse hook
 * in CODEX_CONFIG, which codex runs only once its hash is trusted.
 */

import { spawn } from "node:child_process";
import { join } from "node:path";
import type { AgentAdapter, McpServerSpec, RunFile, TaskGuard } from "../../types.ts";
import { denyRules } from "../rules.ts";
import { guardScript, plainIsolation, quote, RULES } from "../shared.ts";

/** Codex's adapter, named exactly: acpx 0.24.0's own is `^1.1.5`, which npx resolves at run time (1.13.1 on 2026-12-12). */
export const CODEX_ADAPTER = "@agentclientprotocol/codex-acp@1.13.1";

const MATCHER = ".*";
const HOOK_KEY = "/<session-flags>/config.toml:pre_tool_use:0:0";
const HASH_TIMEOUT_MS = 20_000;

/** The command of codex's PreToolUse hook for a run whose guard files are in `dir`. */
const hookCommand = (dir: string) =>
  `${quote(process.execPath)} ${quote(guardScript("codex"))} ${quote(join(dir, RULES))}`;

/** Environment variable names forwarded into Codex's MCP server process (names only, never values). */
export const CODEX_MCP_ENV_VARS = [
  "TYPESAFE_API_KEY",
  "TYPESAFE_MODEL",
  "WIZ_BROWSER_HOME",
  "WIZ_BROWSER_TASK",
  "WIZ_BROWSER_RESEARCH_BASE_URL",
  "WIZ_BROWSER_RESEARCH_WEB",
  "WIZ_BROWSER_SCREENSHOTS",
  "WIZ_BROWSER_HAR",
  "WIZ_BROWSER_ENGINE",
  "WIZ_BROWSER_CLOAKBROWSER_URL",
  "WIZ_BROWSER_CLOAKBROWSER_IMAGE",
  "WIZ_BROWSER_CLOAKBROWSER_ARGS",
  "WIZ_BROWSER_CLOAKBROWSER_SEAT_WAIT_MS",
  "WIZ_BROWSER_STARTUP_MS",
  "WIZ_BROWSER_PLAN_KNOWLEDGE",
  "WIZ_BROWSER_MEMORY_SITE",
  "WIZ_BROWSER_AUX",
  "WIZ_BROWSER_AUX_VISION",
  "WIZ_BROWSER_PAGE_EXTRACT",
  "WIZ_BROWSER_REVIEW",
  "WIZ_BROWSER_WEBARENA_TASK",
  "WIZ_BROWSER_WEBARENA_OUT",
  "WEBARENA_DATASET",
  "WEBARENA_CONFIG",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
];

/**
 * The names for one run: the list above and every `*_API_KEY` of the caller, which aux.json may name as `${VAR}`. The other
 * hosts' MCP server inherits those from the run's environment.
 */
export const codexMcpEnvVars = (env: Record<string, string | undefined>): string[] => [
  ...new Set([...CODEX_MCP_ENV_VARS, ...Object.keys(env).filter((name) => /^[A-Z][A-Z0-9_]*_API_KEY$/.test(name))]),
];

/** The rules a codex run's hook reads. */
const runFiles = (dir: string, guard: TaskGuard | null): RunFile[] =>
  guard ? [{ path: RULES, text: JSON.stringify(denyRules(guard, dir)) }] : [];

/**
 * Codex's environment for every run. codex-acp starts each turn with a sandbox policy of its own whose network is off
 * (and CODEX_CONFIG cannot change that), and wiz-browser needs the network, so the run is in codex's `agent-full-access`
 * mode. `codex-acp` strips inherited env vars from ACP `session/new.mcpServers`, so `mcp_servers` with `env_vars` is
 * passed through `CODEX_CONFIG` (names only). A guarded run's expected answers are denied by a trusted PreToolUse
 * hook in `CODEX_CONFIG`; `hash` is what codex itself reports for this hook (`hooks/list`).
 */
function codexEnv(
  dir: string,
  guarded: boolean,
  hash: string | null,
  mcp: McpServerSpec | null,
  callerEnv: Record<string, string | undefined>,
): Record<string, string> {
  const env: Record<string, string> = { INITIAL_AGENT_MODE: "agent-full-access" };
  if (!guarded && !mcp) return env;
  const config: Record<string, unknown> = {};
  if (mcp) {
    config.mcp_servers = {
      [mcp.name]: { command: mcp.command, args: mcp.args, env_vars: codexMcpEnvVars(callerEnv) },
    };
  }
  if (guarded) {
    if (!hash) throw new Error("codex did not report the guard hook's hash");
    config.hooks = {
      PreToolUse: [{ matcher: MATCHER, hooks: [{ type: "command", command: hookCommand(dir) }] }],
      state: { [HOOK_KEY]: { trusted_hash: hash } },
    };
  }
  return { ...env, CODEX_CONFIG: JSON.stringify(config) };
}

/** The `-c` override with which `codex app-server` is asked for the hash of the guard hook. */
const hookOverride = (dir: string) =>
  `hooks.PreToolUse=[{matcher=${JSON.stringify(MATCHER)},hooks=[{type="command",command=${JSON.stringify(hookCommand(dir))}}]}]`;

/** The hash `hooks/list` reports for the guard hook of a run whose guard files are in `dir`; null if it reports none. */
export function codexHookHash(dir: string): Promise<string | null> {
  return new Promise((done) => {
    const child = spawn("codex", ["app-server", "-c", hookOverride(dir)], {
      cwd: dir,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let buffer = "";
    let finished = false;
    const finish = (hash: string | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.kill();
      done(hash);
    };
    const timer = setTimeout(() => finish(null), HASH_TIMEOUT_MS);
    child.on("error", () => finish(null));
    child.on("close", () => finish(null));
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          const message = JSON.parse(line);
          if (message.id === 2) finish(message.result?.data?.[0]?.hooks?.[0]?.currentHash ?? null);
        } catch {
          // Not a message.
        }
      }
    });
    const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "wiz-browser-batch", version: "0" } } });
    setTimeout(() => send({ method: "initialized" }), 300);
    setTimeout(() => send({ id: 2, method: "hooks/list", params: { cwds: [dir] } }), 600);
  });
}

export const codex: AgentAdapter = {
  name: "codex",
  defaultModel: null,
  confirmed: true,
  mcp: "host",
  profile: () => "full",
  launch: () => ({
    args: ["--agent", `npx -y ${CODEX_ADAPTER}`],
    adapter: CODEX_ADAPTER,
    pinned: true,
    host: null,
  }),
  runFiles,
  hostEnv: async (dir, guarded, deps, mcp) =>
    codexEnv(dir, guarded, guarded ? await deps.codexHookHash(dir) : null, mcp, deps.env),
  isolation: plainIsolation(
    "codex",
    "a PreToolUse hook in CODEX_CONFIG (trusted by its hash) blocks the tool calls that name the answer files or other runs' records",
    "wiz-browser MCP server is pinned to the run's research wrapper in CODEX_CONFIG (with env_vars forwarding)",
    {
      sandbox:
        "codex runs in its agent-full-access mode: codex-acp's own sandbox has no network, which wiz-browser needs",
    },
  ),
};
