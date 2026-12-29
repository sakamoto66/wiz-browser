/** One run through acpx, and the small guards around it. */

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { sleep } from "../../src/core/format.ts";
import {
  acpxArgs,
  carried,
  childEnv,
  EXIT,
  endsWithQuestion,
  KILL_GRACE_MS,
  LIMIT_S,
  readAcpxLog,
  runEnv,
  workspaceEnv,
} from "./acpx.ts";
import { jsonLines, list, prepareAuxConfig } from "./shared.ts";
import { writeSharedBrowserConfig } from "./shared-browser.ts";
import type {
  AcpxExit,
  AgentAdapter,
  ArmRun,
  Deps,
  Job,
  Json,
  McpServerSpec,
  Options,
  RunFile,
  TaskSource,
  UsageCounts,
} from "./types.ts";

const ACPX_MCP_FILE = ".wiz-browser-mcp.json";

const mcpSpecFor = (dir: string): McpServerSpec => ({
  name: "wiz-browser",
  command: join(dir, "bin", "wiz-browser"),
  args: ["mcp"],
});

/** Any JSONL logs written in `home/runs` that are not expected by `task.logs()` (e.g., plain `do.jsonl`). */
function untrackedLogs(job: Job, task: TaskSource, home: string, out: string): string[] {
  const expected = new Set(task.logs(job, home, out).map((path) => resolve(path)));
  const found: string[] = [];
  const runsDir = join(home, "runs");
  for (const stamp of list(runsDir).sort()) {
    const dir = join(runsDir, stamp);
    for (const file of list(dir).sort()) {
      if (!file.endsWith(".jsonl")) continue;
      const full = join(dir, file);
      if (!expected.has(resolve(full))) found.push(full);
    }
  }
  return found;
}

/** The run_end lines of a run's logs; the task source knows where its host writes them. */
function runEnds(job: Job, task: TaskSource, home: string, out: string): Json[] {
  return task.logs(job, home, out).flatMap((log) =>
    jsonLines(log)
      .filter((line) => line?.type === "run_end")
      .map((line) => ({ ...line, log })),
  );
}

/** Whether the engine needs a CloakBrowser container and none is given. */
const needsManagedBrowser = (deps: Deps) =>
  process.env.WIZ_BROWSER_ENGINE === "docker:cloakbrowser" &&
  !process.env.WIZ_BROWSER_CLOAKBROWSER_URL &&
  Boolean(deps.startCloakBrowser);

/** Starts a CloakBrowser container for this run and sets its URLs in env. */
async function startManagedBrowser(job: Job, task: TaskSource, env: Record<string, string>, deps: Deps) {
  const fixtureDirs = (process.env.WIZ_BROWSER_RESEARCH_BASE_URL ? [] : (task.fixtures?.(job) ?? []))
    .filter((dir) => existsSync(resolve(dir)))
    .map((dir) => ({ hostPath: resolve(dir), mountPath: dir }));
  // biome-ignore lint/style/noNonNullAssertion: needsManagedBrowser checked it.
  const browser = await deps.startCloakBrowser!(fixtureDirs.length > 0 ? { fixtureDirs } : undefined);
  env.WIZ_BROWSER_CLOAKBROWSER_URL = browser.url;
  if (browser.fixtureBaseUrl) env.WIZ_BROWSER_RESEARCH_BASE_URL = browser.fixtureBaseUrl;
  return browser;
}

const FALLBACK_STATUSES = new Set(["shutdown", "closed_by_page"]);

/** Matches the MCP server's session-worker shutdown window (`CLOSE_MS` in `src/mcp/worker-client.ts`). */
const DEFAULT_MCP_SHUTDOWN_WAIT_MS = 30_000;

/** True when a `ps` command line belongs to an MCP server or `mcp-worker` using `runDir`. */
export function isLiveMcpLine(line: string, runDir: string): boolean {
  return line.includes(runDir) && /(?:^|\s)mcp(?:-worker)?(?:\s|$)/.test(line);
}

function hasLiveMcpForRunDir(runDir: string): boolean {
  try {
    const out = execFileSync("ps", ["-ww", "-eo", "args="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split(/\r?\n/).some((line) => isLiveMcpLine(line, runDir));
  } catch {
    return false;
  }
}

/**
 * Waits briefly for a detached MCP server referencing `runDir` to finish fallback close, `after()` hooks,
 * and `onShutdown()` before removing `runDir` or releasing resources.
 */
export async function waitForOpenMcpShutdown(
  runDir: string,
  options: {
    maxMs?: number;
    hasLiveMcp?: (runDir: string) => boolean;
    sleep?: (ms: number) => Promise<unknown>;
    now?: () => number;
  } = {},
): Promise<void> {
  const hasLive = options.hasLiveMcp ?? hasLiveMcpForRunDir;
  if (!hasLive(runDir)) return;
  const sleepFn = options.sleep ?? sleep;
  const nowFn = options.now ?? Date.now;
  const deadline = nowFn() + (options.maxMs ?? DEFAULT_MCP_SHUTDOWN_WAIT_MS);
  while (nowFn() < deadline) {
    await sleepFn(100);
    if (!hasLive(runDir)) return;
  }
}

/** Why a run with no host-initiated run_end stopped, from how acpx ended, untracked logs, and what the host said last. */
/**
 * The usage and the session's model a run records. acpx's own usage is used when a count in it is above zero (a host may
 * fill in zeros); positive session counts and keys only the session record has, such as Pi's cost, are not overwritten
 * by zeros from acpx. Without a count, the session record's usage is used, and the reported zeros when there is none.
 */
export function usageAndModel(
  reported: UsageCounts | null,
  record: { usage: UsageCounts | null; model: string | null } | null,
): { usage: UsageCounts | null; session_model?: string } {
  const counted = reported && Object.values(reported).some((value) => value > 0) ? reported : null;
  let usage: UsageCounts | null;
  if (counted) {
    usage = { ...record?.usage };
    for (const [key, value] of Object.entries(counted)) {
      if (value > 0 || (usage[key] ?? 0) <= 0) usage[key] = value;
    }
  } else {
    usage = record?.usage ?? reported ?? null;
  }
  return { usage, ...(record?.model ? { session_model: record.model } : {}) };
}

function whyStopped(
  code: number | null,
  killed: boolean,
  ended: boolean,
  asked: boolean,
  error?: string,
  bypassed = false,
  endStatus?: string | null,
): string {
  const isFallback = ended && typeof endStatus === "string" && FALLBACK_STATUSES.has(endStatus);
  if (ended && !isFallback) return "run_end";
  if (error) return "launch_failed";
  if (killed || code === EXIT.timeout) return "timeout";
  if (code === EXIT.interrupted) return "interrupted";
  if (code === EXIT.denied) return "permission_denied";
  if (code !== EXIT.ok) return "acpx_error";
  if (bypassed) return "wrapper_bypassed";
  if (asked) return "needs_input";
  return isFallback ? (endStatus as string) : "no_run_end";
}

/** The web server of a run whose prompt names a start URL; null when the run needs none of its own. */
export async function leaseWeb(job: Job, task: TaskSource, deps: Deps) {
  if (!task.workspace?.(job)?.web || needsManagedBrowser(deps)) return null;
  if (process.env.WIZ_BROWSER_RESEARCH_BASE_URL || process.env.WIZ_BROWSER_RESEARCH_WEB === "0") return null;
  return deps.researchWeb();
}

/** Gives the run's home the site memory its arm calls for (see MemoryArm). */
function prepareMemory(home: string, options: Options): void {
  const memory = options.memory;
  if (memory?.arm === "warmup") {
    const shared = join(options.out, "memory");
    mkdirSync(shared, { recursive: true });
    symlinkSync(resolve(shared), join(home, "memory"));
  } else if (memory?.arm === "from") {
    cpSync(memory.dir, join(home, "memory"), { recursive: true });
  }
}

/** One run: starts the host through acpx in a working directory of its own and waits for it to exit. */
export async function runTask(
  job: Job,
  task: TaskSource,
  home: string,
  acpxLog: string,
  options: Options,
  adapter: AgentAdapter,
  deps: Deps,
  web: Awaited<ReturnType<typeof leaseWeb>> = null,
  sharedBrowserUrl: string | null = null,
  arm: ArmRun | null = null,
) {
  const started = deps.now();
  let managedBrowser: Awaited<ReturnType<typeof startManagedBrowser>> | null = null;
  let error: string | undefined;
  let exit: AcpxExit = { code: null, killed: false };
  let before = 0;
  let dir: ReturnType<Deps["runDir"]> | null = null;
  let prompt: string | null = null;
  try {
    mkdirSync(home, { recursive: true });
    prepareMemory(home, options);
    prepareAuxConfig(home, deps.env);
    if (sharedBrowserUrl) writeSharedBrowserConfig(home, sharedBrowserUrl);
    mkdirSync(dirname(acpxLog), { recursive: true });
    const run = runEnv(job, home, options, task);
    // Awaited only when needed: the browser is only started for the run that uses it.
    if (needsManagedBrowser(deps)) managedBrowser = await startManagedBrowser(job, task, run, deps);
    const workspace = task.workspace?.(job);
    // The run's own `wiz-browser` reads the pages where the prompt says they are.
    const base = web?.base ?? process.env.WIZ_BROWSER_RESEARCH_BASE_URL;
    if (workspace && base && !run.WIZ_BROWSER_RESEARCH_BASE_URL) run.WIZ_BROWSER_RESEARCH_BASE_URL = base;
    const launch = adapter.launch(deps);
    const guard = task.guard?.(job, run, options.out) ?? null;
    const settings = adapter.settings?.(run, guard, options.full) ?? null;
    const files = (runDir: string): RunFile[] => {
      const mcp = workspace ? mcpSpecFor(runDir) : null;
      const adapterFiles = [...(adapter.runFiles?.(runDir, guard, mcp) ?? [])];
      if (mcp && adapter.mcp === "acpx") {
        adapterFiles.push({
          path: ACPX_MCP_FILE,
          text: JSON.stringify({ mcpServers: [{ name: mcp.name, command: mcp.command, args: mcp.args, env: [] }] }),
        });
      }
      return [...adapterFiles, ...(arm?.files ?? [])];
    };
    dir = deps.runDir(settings, files, workspace, options.playbooks === "on");
    const mcp = workspace ? mcpSpecFor(dir.dir) : null;
    const guardEnv = {
      ...(guard ? (adapter.guardEnv?.(dir.dir) ?? {}) : {}),
      ...(adapter.hostEnv ? await adapter.hostEnv(dir.dir, Boolean(guard), deps, mcp) : {}),
    };
    const mcpConfig = workspace && adapter.mcp === "acpx" && (arm?.mcp ?? true) ? join(dir.dir, ACPX_MCP_FILE) : null;
    prompt = arm ? arm.prompt() : task.prompt(job, options.out, run);
    // An earlier, interrupted run of a WebArena task leaves its log in the same folder.
    before = runEnds(job, task, home, options.out).length;
    exit = await deps.acpx(acpxArgs(launch.args, options.model, prompt, dir.dir, mcpConfig), {
      cwd: dir.dir,
      env: childEnv(deps.env, {
        ...run,
        ...guardEnv,
        ...(workspace ? workspaceEnv(dir.dir) : {}),
        ...(arm?.env(dir.dir) ?? {}),
      }),
      log: acpxLog,
      limitMs: LIMIT_S * 1000 + KILL_GRACE_MS,
    });
    error = exit.error;
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  } finally {
    if (dir) {
      await waitForOpenMcpShutdown(dir.dir, {
        hasLiveMcp: deps.hasLiveMcpForRunDir,
        sleep: deps.sleep,
        now: deps.now,
      });
    }
    // Before the browser goes: a host still working would act on it.
    dir?.remove();
    if (managedBrowser) await managedBrowser.stop();
    await web?.release();
  }
  const ends = runEnds(job, task, home, options.out);
  const firstNew = ends[before] ?? null;
  const end = firstNew ? (ends.filter((one) => one.log === firstNew.log).at(-1) ?? firstNew) : null;
  const untracked = end ? [] : untrackedLogs(job, task, home, options.out);
  const said = readAcpxLog(acpxLog);
  const asked = said.stopReason === "end_turn" && endsWithQuestion(said.lastText) && end?.verified !== true;
  const reason = whyStopped(
    exit.code,
    exit.killed,
    Boolean(end),
    asked,
    error,
    untracked.length > 0,
    typeof end?.status === "string" ? end.status : null,
  );
  const answered = task.afterRun?.(job, options.out, exit.said ?? said.lastText) ?? {};
  return {
    ...answered,
    via: "mcp",
    verified: end?.verified ?? null,
    status: end?.status ?? null,
    attempts: end?.attempts ?? null,
    duration_ms: deps.now() - started,
    prompt,
    end_reason: reason,
    exit_code: exit.code,
    stop_reason: said.stopReason,
    ...usageAndModel(said.usage, adapter.sessionRecord?.(said.sessionId, deps.env) ?? null),
    acp_session_id: said.sessionId,
    acpx_log: existsSync(acpxLog) ? acpxLog : null,
    log: end?.log ?? null,
    ...(untracked.length > 0 ? { untracked_logs: untracked } : {}),
    ...(said.error ? { acpx_error: said.error } : {}),
    ...(error ? { error } : {}),
  };
}

/**
 * True when a `git status --porcelain` line names a path a run's working directory carries (see `carried`).
 * The two status columns and their space are stripped by pattern, not position: a trimmed first line
 * (`M docs/x` for ` M docs/x`) keeps its path intact either way.
 */
function reachesRun(line: string, playbooks: boolean): boolean {
  const paths = line.replace(/^.{1,2}\s+/, "").split(" -> ");
  return paths.some((path) => carried(path.replace(/^"|"$/g, ""), playbooks));
}

/**
 * HEAD, refused with uncommitted or untracked files: they change the conditions and the commit does not show them.
 * A change to what a run's working directory does not carry (docs, tests, instruction files, site memory, env files)
 * cannot change them, and the same rule decides what is copied (`carried`).
 */
export function cleanCommit(deps: Deps, playbooks: boolean): string {
  const changed = deps
    .git("status", "--porcelain", "--untracked-files=all")
    .split("\n")
    .filter((line) => line && reachesRun(line, playbooks))
    .join("\n");
  if (changed) throw new Error(`Commit, stash or ignore these files first:\n${changed}`);
  return deps.git("rev-parse", "HEAD");
}
