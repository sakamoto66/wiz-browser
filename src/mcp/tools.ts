/**
 * Compact MCP tool dispatch (7 verbs) and concise server instructions (~250 tokens).
 * Powered by Jev autonomous execution + Vision fallback.
 */

import { CliExit, type Hooks } from "../commands/context.ts";
import {
  type DoInput,
  executeDo,
  executeInspect,
  executePlaybook,
  executeRead,
  executeSession,
  executeVerify,
  type InspectInput,
  type PlaybookInput,
  type ReadInput,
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
  browser_read: (args) => executeRead(args as unknown as ReadInput),
  browser_verify: (args) => executeVerify(args as unknown as VerifyInput),
  browser_inspect: (args) => executeInspect(args as unknown as InspectInput),
  browser_playbook: (args) => executePlaybook(args as unknown as PlaybookInput),
  browser_session: (args, hooks) => executeSession(args as unknown as SessionInput, hooks),
};

export async function dispatchMcpTool(
  name: string,
  args: Record<string, unknown> = {},
  toolHooks?: McpToolHooks,
  options?: {
    onPrepared?: (preparedArgs: Record<string, unknown>) => void;
    isAbortingShutdown?: () => boolean;
  },
): Promise<unknown> {
  const fn = MCP_DISPATCH[name];
  if (!fn) throw new Error(`Unknown wiz-browser MCP tool: ${name}`);
  if (name === "browser_do") {
    if (args.har !== undefined && typeof args.har !== "boolean") {
      throw new CliExit("`har` must be a boolean (HAR is saved beside the run log).");
    }
    if (args.screenshots !== undefined && typeof args.screenshots !== "boolean") {
      throw new CliExit("`screenshots` must be a boolean.");
    }
    if (args.hostless !== undefined && typeof args.hostless !== "boolean") {
      throw new CliExit("`hostless` must be a boolean.");
    }
    if (args.first_step !== undefined && typeof args.first_step !== "string") {
      throw new CliExit("`first_step` must be a string.");
    }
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
