/**
 * The session process of the MCP server: it runs the tool calls the server forwards and holds the browser
 * connections, so that a browser or library error that ends a process ends this one, not the server (seen with
 * Lightpanda 1.1.0 nightly and allowed_domains: an assertion inside Playwright's connection).
 */

import { pathToFileURL } from "node:url";
import { children } from "../engines/process.ts";
import { enablePersistentMode } from "../service/index.ts";
import { shutdownSessions } from "./shutdown.ts";
import { dispatchMcpTool, isCloseToolCall, type McpToolHooks } from "./tools.ts";
import type { WorkerReply, WorkerRequest } from "./worker-client.ts";

/** The browsers this process started run on their own, so they are ended here before it dies of an error. */
function endBrowsers(error: Error): void {
  process.stderr.write(`wiz-browser session process: ${error.message}\n`);
  for (const pid of children.keys()) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Gone already.
    }
  }
  process.exit(1);
}

/** Serves the server's calls until it says to end, or goes away. */
export function runWorker(toolHooks?: McpToolHooks): Promise<never> {
  enablePersistentMode(true);
  const inFlight = new Set<Promise<unknown>>();
  const inFlightCloses = new Set<Promise<unknown>>();
  let ending = false;
  let aborting = false;

  const end = async (): Promise<void> => {
    if (ending) return;
    ending = true;
    const abort = () => {
      aborting = true;
    };
    await shutdownSessions({ inFlight, inFlightCloses, abort, toolHooks }).catch(() => {});
    process.exit(0);
  };

  async function answer({ id, name, args }: Extract<WorkerRequest, { id: number }>): Promise<void> {
    let reply: WorkerReply;
    let isClose = isCloseToolCall(name, args);
    let run!: Promise<unknown>;
    run = Promise.resolve().then(() =>
      dispatchMcpTool(name, args, toolHooks, {
        isAbortingShutdown: () => aborting,
        onPrepared: (prepared) => {
          isClose = isCloseToolCall(name, prepared);
          if (isClose) inFlightCloses.add(run);
          else inFlightCloses.delete(run);
        },
      }),
    );
    inFlight.add(run);
    if (isClose) inFlightCloses.add(run);
    try {
      reply = { id, result: await run };
    } catch (error) {
      reply = { id, error: error instanceof Error ? error.message : String(error) };
    } finally {
      inFlight.delete(run);
      inFlightCloses.delete(run);
    }
    process.send?.(reply);
  }

  process.on("uncaughtException", endBrowsers);
  process.on("message", (request: WorkerRequest) => {
    if ("shutdown" in request) void end();
    else if (ending) process.send?.({ id: request.id, error: "MCP server is shutting down" } satisfies WorkerReply);
    else void answer(request);
  });
  process.on("disconnect", () => void end());
  process.on("SIGINT", () => void end());
  process.on("SIGTERM", () => void end());
  return new Promise<never>(() => {});
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await runWorker();
