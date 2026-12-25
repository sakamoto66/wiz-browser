/**
 * The wiz-browser CLI with research tasks. Not shipped: run it from the research repository's root as
 * `node research/wiz-browser.ts COMMAND ...`: `do`, `session`, `finish`, `tasks` and `mcp`.
 *
 * `start --task NAME` takes the GOAL and start URL from tasks/NAME.ts and labels the run with it.
 * `finish` then runs the task's verify() on the final page. `tasks` lists available task names
 * without reading task sources.
 *
 * WIZ_BROWSER_TASK names the task of a `do`/`start`/`mcp` without `--task`, preserving the caller's `--goal`/`goal` and
 * `--url`/`url` and hiding `verified` from host tool responses: a batch runs its host as an ordinary user of `wiz-browser`.
 */

import { resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { UsageError } from "../src/args.ts";
import type { IO } from "../src/cli.ts";
import { CliExit, type Hooks, OK } from "../src/commands/context.ts";
import { WizBrowserError } from "../src/core/errors.ts";
import type { ResearchWebLease } from "./web.ts";
import {
  createResearchMcpHooks,
  RESEARCH_DISABLED_TOOLS,
  RESEARCH_RESTRICTED_INSTRUCTIONS,
} from "./wiz-browser-mcp.ts";
import { loadReaper, loadSession, loadTasks, loadWeb, type ResearchWebMeta } from "./wiz-browser-shared.ts";

export {
  createResearchMcpHooks,
  RESEARCH_DISABLED_TOOLS,
  RESEARCH_RESTRICTED_INSTRUCTIONS,
  researchDoneCloseBlockers,
} from "./wiz-browser-mcp.ts";

async function ensureResearchBrowsers() {
  const { registerResearchBrowsers } = await import("./lib/cloakbrowser.ts");
  registerResearchBrowsers();
}

/** Takes `--task NAME` or `--task=NAME` out of the arguments. */
function takeTask(argv: string[]): [string | null, string[]] {
  const rest: string[] = [];
  let task: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--task") {
      task = argv[++i] ?? "";
    } else if (arg.startsWith("--task=")) {
      task = arg.slice("--task=".length);
    } else {
      rest.push(arg);
    }
  }
  if (task === "") throw new UsageError("--task needs a task name");
  return [task, rest];
}

async function load(name: string) {
  const { loadTask, TaskError } = await loadTasks();
  try {
    return await loadTask(name);
  } catch (error) {
    if (error instanceof TaskError) throw new CliExit(error.message);
    throw error;
  }
}

/**
 * A browser that cannot open file: URLs (Lightpanda) needs the fixtures over http. The server root is the repository
 * root; the page is the same, only its address differs, so both browsers can run from one address.
 */
export function researchStartUrl(
  url: string,
  root = process.cwd(),
  base = process.env.WIZ_BROWSER_RESEARCH_BASE_URL,
): string {
  if (!base) return url;
  const prefix = pathToFileURL(`${resolve(root)}${sep}`).href;
  return url.startsWith(prefix) ? `${base.replace(/\/$/, "")}/${url.slice(prefix.length)}` : url;
}

function output(io: IO | undefined, text: string): void {
  (io?.out ?? ((part: string) => process.stdout.write(part)))(text);
}

/** Remembers the lease in the session so a separate finish process can release exactly that server. */
async function rememberLease(
  name: string,
  rest: string[],
  lease: ResearchWebLease,
  io: IO | undefined,
): Promise<boolean> {
  const session = await loadSession();
  session.use(session.idFrom(rest));
  const state = session.load();
  if (state?.task !== name) return false;
  const meta: ResearchWebMeta = { pid: lease.pid, base: lease.base };
  session.save({ ...state, meta: { ...(state.meta ?? {}), research_web: meta } });
  output(io, `RESEARCH_WEB: ${lease.base}\n`);
  return true;
}

/** `tasks`: the research task names. */
async function runTasks(args: string[], io: IO | undefined): Promise<number> {
  const out = io?.out ?? ((text: string) => process.stdout.write(text));
  if (args.includes("--help") || args.includes("-h")) {
    out(
      "usage: node research/wiz-browser.ts tasks\n\nList available research task names (without reading task sources)\n",
    );
    return OK;
  }
  if (args.length > 0) throw new UsageError(`unrecognized arguments: ${args.join(" ")}`);
  const { listTasks } = await loadTasks();
  const names = listTasks();
  if (names.length > 0) out(`${names.join("\n")}\n`);
  return OK;
}

/**
 * `start --run` prints no plan, so a task's GOAL, which the host did not write, would never be shown: it is printed
 * here before the run's output. Without --run, start prints it with the plan.
 */
export function taskGoalLine(args: string[], goal: string): string | null {
  return args.includes("--run") ? `GOAL: ${goal}\n` : null;
}
/** `mcp`: starts the MCP stdio server with research task verification and watcher hooks. */
async function runMcp(): Promise<number> {
  const taskName = process.env.WIZ_BROWSER_TASK || null;
  if (taskName) await load(taskName);
  const restricted = taskName !== null;
  // This file again, as the session process: the hooks are functions, so they are made there.
  const { runMcpStdioServer } = await import("../src/mcp/server.ts");
  await runMcpStdioServer({
    worker: { script: fileURLToPath(import.meta.url), args: ["mcp-worker"] },
    ...(restricted ? { disabledTools: RESEARCH_DISABLED_TOOLS, instructions: RESEARCH_RESTRICTED_INSTRUCTIONS } : {}),
  });
  return OK;
}

/** The session process of `mcp`: the same environment names the same task. */
async function runMcpWorker(): Promise<never> {
  await ensureResearchBrowsers();
  const { runWorker } = await import("../src/mcp/worker.ts");
  const taskName = process.env.WIZ_BROWSER_TASK || null;
  return await runWorker(createResearchMcpHooks(taskName, { restricted: taskName !== null }));
}

/** `do` (or `start`): with --task or WIZ_BROWSER_TASK, supplies the verify() hook; explicit --task also supplies goal and start URL. */
async function runStart(argv: string[], io: IO | undefined): Promise<number> {
  await ensureResearchBrowsers();
  const { startWatched } = await loadReaper();
  const { acquireResearchWeb, releaseResearchWeb } = await loadWeb();
  const args = argv.slice(1).filter((a) => a !== "--run");
  const [given, others] = takeTask(args);
  const fromEnv = given === null ? process.env.WIZ_BROWSER_TASK || null : null;
  const name = given ?? fromEnv;
  if (name === null) return startWatched(["do", ...args], io);
  if (given !== null && others.some((arg) => /^--(goal|url)(=|$)/.test(arg))) {
    throw new CliExit("A task supplies its own goal and start URL. Drop --goal and --url");
  }
  const session = await loadSession();
  session.use(session.idFrom(others));
  const existing = session.load();
  if (existing) {
    // Explicit --task refuses duplicate starts; implicit WIZ_BROWSER_TASK on a follow-up `do` continues the active session.
    if (given !== null || argv[0] === "start") {
      throw new CliExit("A session is active. Run: session close --status abandoned, or start another with --id");
    }
    const researchWeb = existing.meta?.research_web as ResearchWebMeta | undefined;
    const hooks: Hooks = existing.task
      ? {
          hideVerified: Boolean(fromEnv),
          verify: async (browser) => (await (await loadTasks()).loadTask(existing.task)).verify(browser),
        }
      : {};
    try {
      return await startWatched(["do", ...others], io, hooks);
    } finally {
      if (researchWeb && !session.load()) await releaseResearchWeb(process.cwd(), researchWeb.pid);
    }
  }
  const task = await load(name);
  if (fromEnv !== null) {
    return startWatched(["do", ...others], io, {
      task: name,
      hideVerified: true,
      verify: async (browser) => task.verify(browser),
    });
  }
  const lease =
    process.env.WIZ_BROWSER_RESEARCH_WEB === "0" || process.env.WIZ_BROWSER_RESEARCH_BASE_URL
      ? null
      : await acquireResearchWeb();
  let opened = false;
  let remembered = false;
  try {
    const hasItems = others.some((arg) => /^--(checklist|items)(=|$)/.test(arg));
    const argv2 = [
      "do",
      "--goal",
      task.GOAL,
      "--url",
      researchStartUrl(task.startUrl(process.cwd()), process.cwd(), lease?.base),
      ...(hasItems
        ? []
        : ["--checklist", JSON.stringify([{ id: "goal", what: task.GOAL, done_when: "The goal is achieved." }])]),
      ...others,
    ];
    const code = await startWatched(argv2, io, {
      task: name,
      beforeStart: async () => {
        opened = true;
        output(io, `GOAL: ${task.GOAL}\n`);
      },
      verify: async (browser) => task.verify(browser),
    });
    if (lease && opened && session.load()) remembered = await rememberLease(name, others, lease, io);
    return code;
  } finally {
    if (lease && !remembered) {
      if (opened && session.load()) remembered = await rememberLease(name, others, lease, io);
      if (!remembered) await lease.release();
    }
  }
}

/** `session close` (or `finish`): runs the session's task verify() and releases its research web server. */
async function runFinish(argv: string[], io: IO | undefined): Promise<number> {
  await ensureResearchBrowsers();
  const isSessionClose = argv[0] === "session" && argv[1] === "close";
  const args = isSessionClose ? argv.slice(2) : argv.slice(1);
  const session = await loadSession();
  session.use(session.idFrom(args));
  const state = session.load();
  const name = state?.task;
  const researchWeb = state?.meta?.research_web as ResearchWebMeta | undefined;
  const hooks: Hooks = name
    ? {
        hideVerified: Boolean(process.env.WIZ_BROWSER_TASK),
        verify: async (browser) => (await (await loadTasks()).loadTask(name)).verify(browser),
      }
    : {};
  try {
    const { runCommand } = await import("./cli/run.ts");
    return await runCommand(["session", "close", ...args], io, hooks);
  } finally {
    // Invalid close arguments leave the session active; only release after close actually ended it.
    if (researchWeb && !session.load()) {
      const { releaseResearchWeb } = await loadWeb();
      await releaseResearchWeb(process.cwd(), researchWeb.pid);
    }
  }
}

/** Runs one command with research tasks and returns its exit code, as main() does. */
export async function run(argv: string[], io?: IO): Promise<number> {
  const [command, ...args] = argv;
  if (command === "mcp") return runMcp();
  if (command === "mcp-worker") return runMcpWorker();
  if (command === "tasks") return runTasks(args, io);
  if (command === "do" || command === "start") return runStart(argv, io);
  if (command === "finish" || (command === "session" && args[0] === "close")) return runFinish(argv, io);
  await ensureResearchBrowsers();
  const { startWatched } = await loadReaper();
  return startWatched(argv, io);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let code: number;
  try {
    code = await run(process.argv.slice(2));
  } catch (error) {
    const known = error instanceof CliExit || error instanceof UsageError || error instanceof WizBrowserError;
    process.stderr.write(
      `${known ? error.message : error instanceof Error ? (error.stack ?? error.message) : error}\n`,
    );
    code = error instanceof UsageError ? 2 : 1;
  }
  // A leftover connection must not keep the process alive after its output is written.
  process.exit(code);
}
