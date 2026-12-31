/**
 * wiz-browser MCP stdio server (`wiz-browser mcp`).
 * Keeps browser sessions alive across tool calls, in a session process (worker.ts) when one is given, and cleans up
 * throwaway browsers on exit.
 */

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { compactJson } from "./format.ts";
import { getMcpPrompt, MCP_PROMPTS } from "./prompts.ts";
import { isCloseToolCall, MCP_TOOLS, SERVER_INSTRUCTIONS } from "./schemas.ts";
import type { McpToolHooks } from "./tools.ts";
import { sessionWorker, type WorkerSpec } from "./worker-client.ts";

function packageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
      version?: string;
    };
    return pkg.version ?? "1.0.0";
  } catch {
    return "1.0.0";
  }
}

const inFlightClosesFor = new WeakMap<Set<Promise<unknown>>, Set<Promise<unknown>>>();

/** Generates a fresh session id for a new MCP session (matches session-paths ID_PATTERN). */
export function newMcpSessionId(): string {
  return `mcp-${process.pid}-${randomBytes(4).toString("hex")}`;
}

const SESSION_REQUIRED_TOOLS = new Set(["browser_verify"]);

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function requiresSession(name: string, args: Record<string, unknown>): boolean {
  if (SESSION_REQUIRED_TOOLS.has(name)) return true;
  if (name === "browser_session") {
    return args.action === "close" || args.action === "auth_save" || args.action === "diagnostics";
  }
  if (name === "browser_playbook") return args.action === "save" && Boolean(args.from_session);
  return false;
}

function missingSessionError(name: string, ownedSessions: ReadonlySet<string>): string {
  const startHint =
    name === "browser_do" ? " To start a new session, pass `url` or `playbook` (a new `session` id is returned)." : "";
  const activeHint =
    ownedSessions.size > 0 ? ` Active sessions in this MCP server: ${[...ownedSessions].join(", ")}.` : "";
  return `\`session\` is required for ${name}. Pass the \`session\` id returned by \`browser_do\`.${startHint}${activeHint}`;
}

/**
 * Resolves `args.session` for an MCP tool call:
 * - Explicit `session` is kept (trimmed).
 * - Omitted `session` on `browser_do` with `url` or `playbook` starts a new session with a fresh id.
 * - Omitted `session` on any other session-scoped call is rejected with an actionable error.
 */
function resolveCallSession(
  name: string,
  rawArgs: Record<string, unknown>,
  ownedSessions: ReadonlySet<string>,
): { args: Record<string, unknown> } | { error: string } {
  if (hasText(rawArgs.session)) {
    const trimmed = rawArgs.session.trim();
    return { args: trimmed === rawArgs.session ? rawArgs : { ...rawArgs, session: trimmed } };
  }
  if (name === "browser_do") {
    if (hasText(rawArgs.url) || hasText(rawArgs.playbook)) {
      return { args: { ...rawArgs, session: newMcpSessionId() } };
    }
    return { error: missingSessionError(name, ownedSessions) };
  }
  if (requiresSession(name, rawArgs)) {
    return { error: missingSessionError(name, ownedSessions) };
  }
  return { args: rawArgs };
}

function updateOwnedSessions(
  name: string,
  args: Record<string, unknown>,
  result: unknown,
  ownedSessions: Set<string>,
): void {
  const payload = result && typeof result === "object" ? (result as Record<string, unknown>) : null;
  if (name === "browser_do" && payload && typeof payload.session === "string") {
    if (payload.closed === true) ownedSessions.delete(payload.session);
    else ownedSessions.add(payload.session);
  } else if (name === "browser_session" && args.action === "close") {
    const sid = typeof payload?.session === "string" ? payload.session : hasText(args.session) ? args.session : null;
    if (sid) ownedSessions.delete(sid);
  }
}

export function createMcpServer(options?: {
  toolHooks?: McpToolHooks;
  inFlight?: Set<Promise<unknown>>;
  isShuttingDown?: () => boolean;
  isAbortingShutdown?: () => boolean;
  /** Tools removed from the advertised list and rejected when called (research runs only). */
  disabledTools?: ReadonlySet<string>;
  instructions?: string;
  /** Runs the tool calls in a process of their own; toolHooks are then that process's. */
  worker?: ReturnType<typeof sessionWorker>;
}): Server {
  const ownedSessions = new Set<string>();
  const server = new Server(
    { name: "wiz-browser", version: packageVersion() },
    {
      capabilities: { tools: {}, prompts: {} },
      instructions: options?.instructions ?? SERVER_INSTRUCTIONS,
    },
  );

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: MCP_PROMPTS,
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;
    return getMcpPrompt(name, (rawArgs ?? {}) as Record<string, string>);
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: options?.disabledTools?.size
      ? MCP_TOOLS.filter((tool) => !options.disabledTools?.has(tool.name))
      : MCP_TOOLS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (options?.isShuttingDown?.()) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error: "MCP server is shutting down" }) }],
      };
    }
    const { name, arguments: rawArgs } = request.params;
    if (options?.disabledTools?.has(name)) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error: `Tool ${name} is not available in this run` }) }],
      };
    }
    const resolved = resolveCallSession(name, (rawArgs ?? {}) as Record<string, unknown>, ownedSessions);
    if ("error" in resolved) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error: resolved.error }) }],
      };
    }
    const args = resolved.args;
    const closeSet = options?.inFlight ? inFlightClosesFor.get(options.inFlight) : undefined;
    let isClose = isCloseToolCall(name, args);
    let run!: Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }>;
    run = (async () => {
      try {
        const worker = options?.worker;
        const result = worker
          ? await worker.call(name, args)
          : await (await import("./tools.ts")).dispatchMcpTool(name, args, options?.toolHooks, {
              isAbortingShutdown: options?.isAbortingShutdown,
              onPrepared: (preparedArgs) => {
                isClose = isCloseToolCall(name, preparedArgs);
                if (isClose) closeSet?.add(run);
                else closeSet?.delete(run);
              },
            });
        updateOwnedSessions(name, args, result, ownedSessions);
        return {
          content: [{ type: "text", text: compactJson(result) }],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("browser process died")) ownedSessions.clear();
        // The host does not know the id made for it, and cannot close a session it cannot name.
        const opened = name === "browser_do" && !hasText(rawArgs?.session) ? String(args.session) : null;
        const left = opened && (await import("../storage/session.ts")).load(opened) ? opened : null;
        if (left) ownedSessions.add(left);
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ error: message, ...(left ? { session: left } : {}) }) }],
        };
      }
    })();
    options?.inFlight?.add(run);
    if (isClose) closeSet?.add(run);
    try {
      return await run;
    } finally {
      options?.inFlight?.delete(run);
      closeSet?.delete(run);
    }
  });

  return server;
}

export async function runMcpStdioServer(options?: {
  toolHooks?: McpToolHooks;
  stdin?: Readable;
  stdout?: Writable;
  disabledTools?: ReadonlySet<string>;
  instructions?: string;
  /** Run the sessions in a child process (what the shipped server does). Absent: in this process (tests). */
  worker?: WorkerSpec;
}): Promise<void> {
  if (!options?.worker) {
    const { enablePersistentMode } = await import("../service/index.ts");
    enablePersistentMode(true);
  }
  const stdin = options?.stdin ?? process.stdin;
  const stdout = options?.stdout ?? process.stdout;
  const inFlight = new Set<Promise<unknown>>();
  const inFlightCloses = new Set<Promise<unknown>>();
  inFlightClosesFor.set(inFlight, inFlightCloses);
  let shuttingDown = false;
  let abortingShutdown = false;
  const worker = options?.worker ? sessionWorker(options.worker) : undefined;
  const server = createMcpServer({
    worker,
    toolHooks: options?.toolHooks,
    inFlight,
    isShuttingDown: () => shuttingDown,
    isAbortingShutdown: () => abortingShutdown,
    disabledTools: options?.disabledTools,
    instructions: options?.instructions,
  });
  const transport = new StdioServerTransport(stdin, stdout);

  let shutdownPromise: Promise<void> | null = null;
  let resolveDone = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const onSignal = () => {
    void shutdown();
  };
  const onInputEnd = () => {
    void shutdown();
  };

  const cleanupInputListeners = () => {
    stdin.off("end", onInputEnd);
    stdin.off("close", onInputEnd);
  };

  const cleanupSignalListeners = () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };

  const shutdown = (): Promise<void> => {
    if (!shutdownPromise) {
      shuttingDown = true;
      cleanupInputListeners();
      // Keep SIGINT/SIGTERM handlers armed until shutdown completes so a client SIGTERM
      // sent shortly after stdin closes does not kill the fallback close mid-flight.
      shutdownPromise = (async () => {
        try {
          const abort = () => {
            abortingShutdown = true;
          };
          if (worker) {
            abort();
            await worker.close().catch(() => {});
          } else {
            const { shutdownSessions } = await import("./shutdown.ts");
            await shutdownSessions({ inFlight, inFlightCloses, abort, toolHooks: options?.toolHooks });
          }
          await server.close().catch(() => {});
        } finally {
          cleanupSignalListeners();
          resolveDone();
        }
      })();
    }
    return shutdownPromise;
  };

  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  stdin.once("end", onInputEnd);
  stdin.once("close", onInputEnd);
  server.onclose = () => {
    void shutdown();
  };

  try {
    await server.connect(transport);
  } catch (error) {
    cleanupInputListeners();
    cleanupSignalListeners();
    throw error;
  }

  if (stdin.readableEnded || stdin.destroyed) {
    void shutdown();
  }

  await done;
}
