/** OpenCode: its own ACP server (`opencode acp`), with MCP pinning and optional guard rules in opencode.json. */

import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import type { AgentAdapter, McpServerSpec, RunFile, TaskGuard } from "../../types.ts";
import { denyRules } from "../rules.ts";
import { plainIsolation } from "../shared.ts";

/**
 * OpenCode reads `<working directory>/opencode.json`. A path inside the working directory is matched relative to it
 * and one outside it as an absolute path, and the guard's paths are outside it (plus `runFolders` inside it). `read`
 * and `bash` rules stop the read tool and shell commands; the grep and glob tools only ask `external_directory` about
 * the folder they search, so the guard's folders are denied there too. Only denials are written, so everything else
 * is as it was. A search of a folder above the guard's, or of the answer file itself, is not stopped (tried on
 * opencode 2.4.5).
 * When `mcp` is provided, `mcp.servers.<name>` overrides any user-global server with the same name.
 */
function runFiles(dir: string, guard: TaskGuard | null, mcp: McpServerSpec | null): RunFile[] {
  if (!guard && !mcp) return [];
  const config: Record<string, unknown> = { $schema: "https://opencode.ai/config.json" };
  if (guard) {
    const rules = denyRules(guard, dir);
    const deny = (patterns: string[]) => Object.fromEntries(patterns.map((pattern) => [pattern, "deny"]));
    const runAbs = (guard.runFolders ?? []).map((folder) => resolve(dir, folder));
    const runRel = (guard.runFolders ?? []).flatMap((folder) => [folder, `${folder}/*`, `${folder}/**`]);
    const absFolders = [...guard.folders, ...runAbs];
    const folders = absFolders.flatMap((folder) => [folder, `${folder}/*`, `${folder}/**`]);
    config.permission = {
      read: deny([...guard.files, ...folders, ...runRel, ...guard.commands.map((pattern) => `*${pattern.glob}`)]),
      bash: deny([...rules.commands, ...guard.commands.map((pattern) => pattern.glob)].map((one) => `*${one}*`)),
      external_directory: deny(absFolders.flatMap((folder) => [folder, `${folder}/*`])),
    };
  }
  if (mcp) {
    config.mcp = {
      servers: {
        [mcp.name]: { type: "local", command: [mcp.command, ...mcp.args] },
      },
    };
  }
  return [{ path: "opencode.json", text: JSON.stringify(config) }];
}

/** One model object (`{id, providerID, variant?}`) as the session API carries it, in `provider/model#variant` form. */
function modelName(model: unknown): string | null {
  if (typeof model !== "object" || model === null) return null;
  const { id, providerID, variant } = model as { id?: unknown; providerID?: unknown; variant?: unknown };
  if (typeof id !== "string" || typeof providerID !== "string") return null;
  const suffix = typeof variant === "string" && variant !== "default" ? `#${variant}` : "";
  return `${providerID}/${id}${suffix}`;
}

/**
 * The caller's selected OpenCode model in `provider/model#variant` form, for the child sessions. Newer OpenCode
 * sessions carry no model, so the model of the session's latest assistant message stands in for the selection.
 */
export function opencodeParentModel(env: Record<string, string | undefined> = process.env): string | null {
  const session = env.OPENCODE_SESSION_ID;
  if (!session) return null;
  const get = (path: string): unknown =>
    JSON.parse(
      execFileSync("opencode", ["api", "get", path], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }),
    );
  try {
    const fromSession = modelName(
      (get(`/api/session/${encodeURIComponent(session)}`) as { data?: { model?: unknown } }).data?.model,
    );
    if (fromSession) return fromSession;
  } catch {
    // Fall through to the session's messages.
  }
  try {
    const reply = get(`/api/session/${encodeURIComponent(session)}/message?limit=5`) as {
      data?: Array<{ type?: unknown; model?: unknown; time?: { created?: unknown } }>;
    };
    let best: { at: number; name: string } | null = null;
    for (const message of reply.data ?? []) {
      if (message.type !== "assistant") continue;
      const name = modelName(message.model);
      const at = typeof message.time?.created === "number" ? message.time.created : 0;
      if (name && (!best || at >= best.at)) best = { at, name };
    }
    return best?.name ?? null;
  } catch {
    return null;
  }
}

export const opencode: AgentAdapter = {
  name: "opencode",
  // No default: the child uses the model the caller has selected, and none is passed when the caller names none.
  defaultModel: null,
  callerModel: (deps) => deps.parentModel(),
  confirmed: false,
  mcp: "host",
  profile: () => "full",
  launch: (deps) => {
    const bin = deps.which("opencode");
    if (!bin) throw new Error("opencode is not on PATH");
    return {
      args: ["--agent", `${bin} acp`],
      adapter: "opencode acp",
      pinned: false,
      host: deps.hostVersion("opencode"),
    };
  },
  runFiles,
  detect: {
    env: (env) => Boolean(env.OPENCODE || env.OPENCODE_SESSION_ID),
    process: /^opencode(?:-.*)?$/,
  },
  isolation: plainIsolation(
    "opencode",
    "permission.read and permission.bash deny rules in the run's opencode.json",
    "wiz-browser MCP server is pinned to the run's research wrapper in the run's opencode.json",
  ),
};
