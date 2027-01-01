/**
 * The `wiz-browser` command of a WebArena batch run. Not shipped. The host is an ordinary user of `wiz-browser` and knows of
 * no task: WIZ_BROWSER_WEBARENA_TASK and WIZ_BROWSER_WEBARENA_OUT name it. `start` takes the task's GOAL, start URL, sign-in
 * and HAR path, as `webarena.ts start --task-id` does, without saying so. Every other command is wiz-browser's own.
 */

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { UsageError } from "../src/args.ts";
import type { IO } from "../src/cli.ts";
import { CliExit, OK } from "../src/commands/context.ts";
import { WizBrowserError } from "../src/core/errors.ts";
import type { McpToolHooks } from "../src/mcp/tools.ts";
import { DEFAULT_ID } from "../src/storage/session-paths.ts";
import { RESEARCH_DISABLED_TOOLS, RESEARCH_RESTRICTED_INSTRUCTIONS } from "./wiz-browser-mcp.ts";

const loadSession = () => import("../src/storage/session.ts");
const loadReaper = () => import("./session-reaper.ts");
const loadCommands = () => import("./webarena/commands.ts");
const loadHar = () => import("./webarena/har.ts");
const loadHarTrim = () => import("./webarena/har-trim.ts");
async function ensureResearchBrowsers() {
  const { registerResearchBrowsers } = await import("./lib/cloakbrowser.ts");
  registerResearchBrowsers();
}

/** The lines `do --task-id` adds, which would tell the host of the benchmark. */
const ABOUT_TASK = /^(WARNING: ignored |WEBARENA_TASK:|START_URLS:|AUTO_LOGIN:|RESET_BOOKMARKS )/;

const quietMcpIO: IO = {
  // Never write anything to stdout under MCP stdio transport.
  out: () => {},
  err: (text) => {
    if (!ABOUT_TASK.test(text)) process.stderr.write(text);
  },
};

interface WebArenaHarMeta {
  task_dir?: string;
  trace_file_name?: string;
  har_file_name?: string;
}

/** Closed means gone, or kept only for its press ledger (press-safety section 4). */
function gone(session: { load: (sid: string) => { press_kept?: boolean } | null }, sid: string): boolean {
  const state = session.load(sid);
  return !state || state.press_kept === true;
}

async function materializeFromMeta(meta: unknown): Promise<void> {
  const wa = (meta as { webarena?: WebArenaHarMeta } | null | undefined)?.webarena;
  if (wa?.task_dir && wa.trace_file_name) {
    const { finalizeHar } = await loadHarTrim();
    finalizeHar(wa.task_dir, wa.trace_file_name);
  }
}

/**
 * MCP tool hooks for WebArena batch runs: keeps the host's `goal` and `url` while attaching
 * HAR recording, `wiz-browser.jsonl` logging, pre-authentication, idle-browser watching, and canonical HAR materialization.
 */
export function createWebArenaMcpHooks(
  taskIdRaw?: string,
  outDirRaw?: string,
  options?: { restricted?: boolean },
): McpToolHooks {
  const runId = randomBytes(6).toString("hex");
  return {
    async beforeTool(name, args) {
      if (options?.restricted && name === "browser_playbook" && args.action !== "list" && args.action !== "get") {
        throw new CliExit(
          `browser_playbook action "${String(args.action ?? "")}" is not available in this run; use "list" or "get"`,
        );
      }
      if (
        options?.restricted &&
        name === "browser_session" &&
        typeof args.action === "string" &&
        args.action !== "close" &&
        args.action !== "list"
      ) {
        throw new CliExit(
          `browser_session action "${args.action}" is not available in this run; use "close" or "list"`,
        );
      }
      const sid = typeof args.session === "string" && args.session.trim() ? args.session.trim() : DEFAULT_ID;
      if (name === "browser_session" && args.action === "close") {
        const session = await loadSession();
        const meta = session.load(sid)?.meta;
        return {
          args,
          after: async () => {
            if (gone(session, sid)) await materializeFromMeta(meta);
          },
        };
      }
      if (name !== "browser_do") return { args };
      const session = await loadSession();
      const existing = session.load(sid);
      if (existing || !taskIdRaw || !outDirRaw) {
        const meta = existing?.meta;
        return {
          args,
          hooks: {
            beforeStart: async (chromeState, attachedSid) => {
              const { spawnWatcher } = await loadReaper();
              spawnWatcher(chromeState, attachedSid ?? sid);
            },
          },
          ...(args.close
            ? {
                after: async () => {
                  if (gone(session, sid)) await materializeFromMeta(meta);
                },
              }
            : {}),
        };
      }
      const { prepareWebArenaSession } = await loadCommands();
      const prepared = prepareWebArenaSession(taskIdRaw, outDirRaw, {
        explicitAuth: Boolean(args.auth),
        io: quietMcpIO,
        watch: true,
        sessionId: sid,
      });
      const { recordRunHarFile } = await loadHar();
      recordRunHarFile(prepared.taskDir, runId, prepared.harPath);
      return {
        args: { ...args, har: prepared.harPath },
        hooks: prepared.hooks,
        ...(args.close
          ? {
              after: async () => {
                if (gone(session, sid) && existsSync(prepared.harPath)) await materializeFromMeta(prepared.hooks.meta);
              },
            }
          : {}),
      };
    },
    onCloseFallback(sid, state) {
      return {
        after: async () => {
          const session = await loadSession();
          if (gone(session, sid)) await materializeFromMeta(state.meta);
        },
      };
    },
  };
}

export async function run(argv: string[], io?: IO): Promise<number> {
  const id = process.env.WIZ_BROWSER_WEBARENA_TASK;
  const out = process.env.WIZ_BROWSER_WEBARENA_OUT;
  const restricted = Boolean(id);
  if (argv[0] === "mcp") {
    // This file again, as the session process: the hooks are functions, so they are made there.
    const { runMcpStdioServer } = await import("../src/mcp/server.ts");
    await runMcpStdioServer({
      worker: { script: fileURLToPath(import.meta.url), args: ["mcp-worker"] },
      ...(restricted ? { disabledTools: RESEARCH_DISABLED_TOOLS, instructions: RESEARCH_RESTRICTED_INSTRUCTIONS } : {}),
    });
    return OK;
  }
  await ensureResearchBrowsers();
  if (argv[0] === "mcp-worker") {
    const { runWorker } = await import("../src/mcp/worker.ts");
    return await runWorker(createWebArenaMcpHooks(id, out, { restricted }));
  }
  const session = await loadSession();
  const { startWatched } = await loadReaper();
  const isFinish = argv[0] === "finish";
  if (isFinish || (argv[0] === "session" && argv[1] === "close")) {
    const closeArgs = isFinish ? ["session", "close", ...argv.slice(1)] : argv;
    const closeSid = session.idFrom(closeArgs.slice(2));
    const meta = session.load(closeSid)?.meta;
    const code = await startWatched(closeArgs, io);
    if (gone(session, closeSid)) await materializeFromMeta(meta);
    return code;
  }
  const sid = session.idFrom(argv.slice(1));
  const isEntry = argv[0] === "do" || argv[0] === "start";
  if (!isEntry || !id || !out || argv.includes("--help")) return startWatched(argv, io);
  session.use(sid);
  if (argv[0] === "do" && session.load(sid)) {
    const meta = session.load(sid)?.meta;
    const code = await startWatched(argv, io);
    if (gone(session, sid)) await materializeFromMeta(meta);
    return code;
  }
  const write = io?.out ?? ((text: string) => process.stdout.write(text));
  const warn = io?.err ?? ((text: string) => process.stderr.write(text));
  const quiet: IO = {
    ...io,
    out: (text) => void (ABOUT_TASK.test(text) || write(text)),
    err: (text) => void (ABOUT_TASK.test(text) || warn(text)),
  };
  const { COMMANDS } = await loadCommands();
  return COMMANDS.do(["--task-id", id, "--out-dir", out, ...argv.slice(1)], quiet);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  let code: number;
  try {
    code = await run(process.argv.slice(2));
  } catch (error) {
    const { WebArenaError } = await import("./webarena/sites.ts");
    const known =
      error instanceof CliExit ||
      error instanceof UsageError ||
      error instanceof WizBrowserError ||
      error instanceof WebArenaError;
    process.stderr.write(
      `${known ? error.message : error instanceof Error ? (error.stack ?? error.message) : error}\n`,
    );
    code = error instanceof UsageError ? 2 : 1;
  }
  // A leftover connection must not keep the process alive after its output is written.
  process.exit(code);
}
