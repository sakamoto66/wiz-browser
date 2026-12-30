/**
 * Compact MCP tool dispatch (4 tools) and concise server instructions.
 * Powered by Jev autonomous execution + Vision fallback.
 */

import { CliExit, type Hooks } from "../commands/context.ts";
import {
  type DoInput,
  executeDo,
  executePlaybook,
  executeSession,
  executeVerify,
  type PlaybookInput,
  type SessionInput,
  type VerifyInput,
} from "../service/index.ts";
import type * as session from "../storage/session.ts";
import { isCloseToolCall, MCP_TOOLS, SERVER_INSTRUCTIONS } from "./schemas.ts";

export { isCloseToolCall, MCP_TOOLS, SERVER_INSTRUCTIONS };

interface McpToolCall {
  args: Record<string, unknown>;
  hooks?: Hooks;
  after?: () => Promise<void> | void;
}

interface McpToolCloseFallback {
  hooks?: Hooks;
  after?: () => Promise<void> | void;
}

export interface McpToolHooks {
  beforeTool?: (name: string, args: Record<string, unknown>) => Promise<McpToolCall> | McpToolCall;
  onCloseFallback?: (sessionId: string, state: session.State) => Promise<McpToolCloseFallback> | McpToolCloseFallback;
  onShutdown?: () => Promise<void> | void;
}

const MCP_DISPATCH: Record<string, (args: Record<string, unknown>, hooks?: Hooks) => Promise<unknown>> = {
  browser_do: (args, hooks) => executeDo(args as unknown as DoInput, hooks),
  browser_verify: (args) => executeVerify(args as unknown as VerifyInput),
  browser_playbook: (args) => executePlaybook(args as unknown as PlaybookInput),
  browser_session: (args, hooks) => executeSession(args as unknown as SessionInput, hooks),
};

const DEPRECATED_DO_KEYS = [
  "checklist",
  "checklist_edits",
  "completed_items",
  "items",
  "item_edits",
  "checks",
  "assert",
] as const;

export async function dispatchMcpTool(
  name: string,
  args: Record<string, unknown> = {},
  toolHooks?: McpToolHooks,
  options?: {
    onPrepared?: (preparedArgs: Record<string, unknown>) => void;
    isAbortingShutdown?: () => boolean;
  },
): Promise<unknown> {
  if (name === "browser_read") {
    throw new CliExit(
      "`browser_read` was removed in 2.4: use `browser_do` (automatic page/table extraction, drilldown, and Jev Vision) or `browser_verify`.",
    );
  }
  if (name === "browser_inspect") {
    throw new CliExit(
      '`browser_inspect` was removed: use predicates (`console-errors=0`, `no-network-error`, `network:<substr>=<status>`, `downloaded:<substr>`) in `browser_do`/`browser_verify`, `DoResult.downloads` for completed downloads, or `browser_session(action: "diagnostics", what: "console"|"network")` for raw debug logs.',
    );
  }
  const fn = MCP_DISPATCH[name];
  if (!fn) throw new Error(`Unknown wiz-browser MCP tool: ${name}`);
  if (name === "browser_playbook" && args.action === "record") {
    throw new CliExit(
      '`browser_playbook(action: "record")` was removed from MCP (blocking timeout risk): use `record_start` and `record_stop` instead.',
    );
  }
  if (name === "browser_do") {
    const deprecated = DEPRECATED_DO_KEYS.filter((key) => key in args);
    if (deprecated.length) {
      throw new CliExit(
        `\`${deprecated.join("`, `")}\` ${deprecated.length > 1 ? "were" : "was"} removed in 2.4: pass \`goal\`, \`values\`, \`checkpoints\`, \`note\`, or \`human_done\` instead.`,
      );
    }
    if (args.har !== undefined && typeof args.har !== "boolean") {
      throw new CliExit("`har` must be a boolean (HAR is saved beside the run log).");
    }
    if (args.screenshots !== undefined && typeof args.screenshots !== "boolean") {
      throw new CliExit("`screenshots` must be a boolean.");
    }
    if (args.aux !== undefined && typeof args.aux !== "string") {
      throw new CliExit("`aux` must be a string (aux.json model name or 'off').");
    }
    if (args.aux_vision !== undefined && typeof args.aux_vision !== "string") {
      throw new CliExit("`aux_vision` must be a string (aux.json model name or 'off').");
    }
  }
  if (name === "browser_session" && "exempt_items" in args) {
    throw new CliExit("`exempt_items` was removed in 2.4 along with checklists; omit it when closing a session.");
  }
  if (!toolHooks?.beforeTool) {
    if (options?.isAbortingShutdown?.()) throw new Error("MCP server is shutting down");
    return await fn(args);
  }
  const prepared = await toolHooks.beforeTool(name, args);
  options?.onPrepared?.(prepared.args);
  try {
    if (options?.isAbortingShutdown?.()) throw new Error("MCP server is shutting down");
    return await fn(prepared.args, prepared.hooks);
  } finally {
    await prepared.after?.();
  }
}
