/** Subcommand handlers for the WebArena-Verified research wrapper. */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import { basename, join, resolve } from "node:path";
import { UsageError } from "../../src/args.ts";
import type { IO } from "../../src/cli.ts";
import { CliExit, type Hooks, OK } from "../../src/commands/context.ts";
import { stamp } from "../../src/core/format.ts";
import { writeFileAtomic } from "../../src/core/fs.ts";
import { logOnce } from "../../src/core/metrics.ts";
import * as workspace from "../../src/core/workspace.ts";
import type { StorageState } from "../../src/storage/auth.ts";
import * as session from "../../src/storage/session.ts";
import { runCommand } from "../cli/run.ts";
import { spawnWatcher, startWatched } from "../session-reaper.ts";
import { preAuthenticate } from "./auth.ts";
import { inspectSiteConfigs, loadConfig, resolveAutoLoginTargets, type WebArenaConfig } from "./config.ts";
import { listTasksPublic, loadTaskPublic, resolveDatasetPath } from "./dataset.ts";
import { materializeHar, uniqueHarPath } from "./har.ts";
import { finalizeHar } from "./har-trim.ts";
import { writeHtmlReport } from "./html.ts";
import { formatReportMarkdown, summarizeRunDir } from "./report.ts";
import { validateAgentResponse } from "./response.ts";
import { normalizeSiteKey, SITES_BY_ID, WebArenaError } from "./sites.ts";

interface WebArenaSessionMeta {
  task_id: number;
  out_dir: string;
  task_dir: string;
  sites: string[];
  start_urls: string[];
  config_path: string | null;
  agent_response_file_name: string;
  eval_result_file_name: string;
  trace_file_name: string;
  har_file_name: string;
}

/** Extracts named string options and boolean flags from argv, returning them and the remaining args. */
function takeOptions(
  argv: string[],
  valueNames: string[],
  flagNames: string[] = [],
): { values: Record<string, string | null>; flags: Record<string, boolean>; rest: string[] } {
  const values: Record<string, string | null> = Object.fromEntries(valueNames.map((n) => [n, null]));
  const flags: Record<string, boolean> = Object.fromEntries(flagNames.map((n) => [n, false]));
  const rest: string[] = [];
  const valueSet = new Set(valueNames);
  const flagSet = new Set(flagNames);
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      rest.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    const name = eq < 0 ? token.slice(2) : token.slice(2, eq);
    if (flagSet.has(name)) {
      if (eq >= 0) throw new UsageError(`--${name} takes no value`);
      flags[name] = true;
      continue;
    }
    if (valueSet.has(name)) {
      if (eq >= 0) {
        values[name] = token.slice(eq + 1);
      } else {
        const next = argv[++i];
        if (next === undefined) throw new UsageError(`--${name} expects a value`);
        values[name] = next;
      }
      continue;
    }
    rest.push(token);
  }
  return { values, flags, rest };
}

function parseTaskId(raw: string | null): number {
  if (raw === null || !/^\d+$/.test(raw.trim())) throw new UsageError("--task-id must be a non-negative integer");
  return Number.parseInt(raw.trim(), 10);
}

function parsePositiveInt(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw.trim())) throw new UsageError(`${flag} must be a positive integer`);
  const value = Number.parseInt(raw.trim(), 10);
  if (value < 1) throw new UsageError(`${flag} must be a positive integer`);
  return value;
}

function parseSitesList(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length ? items : undefined;
}

function currentGitRev(): string | null {
  try {
    return (
      execFileSync("git", ["rev-parse", "--short", "HEAD"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || null
    );
  } catch {
    return null;
  }
}

function updateRunMeta(outDir: string, datasetPath: string, sites: string[]): void {
  const metaPath = join(outDir, "run_meta.json");
  const now = new Date().toISOString();
  let existing: { created_at?: string; sites?: string[]; git_rev?: string | null } = {};
  if (existsSync(metaPath)) {
    try {
      existing = JSON.parse(readFileSync(metaPath, "utf8")) as typeof existing;
    } catch {
      existing = {};
    }
  }
  const mergedSites = [...new Set([...(existing.sites ?? []), ...sites])].sort();
  const payload = {
    created_at: existing.created_at ?? now,
    updated_at: now,
    git_rev: existing.git_rev ?? currentGitRev(),
    node_version: process.version,
    dataset_file: basename(datasetPath),
    sites: mergedSites,
  };
  writeFileAtomic(metaPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
}

function runEvalTasks(
  options: {
    outputDir: string;
    taskIds?: string | null;
    sites?: string | null;
    configPath?: string | null;
    quiet?: boolean;
  },
  io: IO,
): string {
  // The external evaluator reads the canonical trace name; put each run's unique HAR there first.
  const outDir = resolve(options.outputDir);
  const { config } = loadConfig(options.configPath);
  const taskIds = options.taskIds
    ? options.taskIds
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
    : existsSync(outDir)
      ? readdirSync(outDir).filter((name) => /^\d+$/.test(name))
      : [];
  for (const id of taskIds) materializeHar(join(outDir, id), config.trace_file_name);
  const cliArgs = ["webarena-verified", "eval-tasks", "--output-dir", outDir];
  if (options.taskIds) cliArgs.push("--task-ids", options.taskIds);
  if (options.sites) cliArgs.push("--sites", options.sites);
  if (options.configPath) cliArgs.push("--config", resolve(options.configPath));
  try {
    const out = execFileSync("uvx", cliArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    if (!options.quiet && out.trim()) io.out(`${out.trimEnd()}\n`);
    return out;
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    if (err.stdout?.trim()) io.out(`${err.stdout.trimEnd()}\n`);
    throw new CliExit(
      `webarena-verified eval-tasks failed: ${(err.stderr || err.message || String(error)).trim().split("\n")[0]}`,
    );
  }
}

function summarizeEvalResult(evalResultPath: string): string | null {
  if (!existsSync(evalResultPath)) return null;
  try {
    const data = JSON.parse(readFileSync(evalResultPath, "utf8")) as {
      score?: number;
      status?: string;
      task_id?: number;
    };
    return `VERIFY: task_id=${data.task_id ?? "?"} status=${data.status ?? "?"} score=${data.score ?? "?"} (WebArena eval)`;
  } catch {
    return null;
  }
}

async function probeUrl(url: string, timeoutMs: number): Promise<{ reachable: boolean; detail: string }> {
  try {
    const res = await fetch(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    return { reachable: true, detail: `HTTP ${res.status}` };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { reachable: false, detail: msg.split("\n")[0] };
  }
}

function statusOption(argv: string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--status") return argv[i + 1] ?? null;
    if (argv[i].startsWith("--status=")) return argv[i].slice("--status=".length);
  }
  return null;
}

async function commandInfo(args: string[], io: IO): Promise<number> {
  const { values, rest } = takeOptions(args, ["task-id", "dataset", "config"]);
  if (rest.length) throw new UsageError(`unrecognized arguments: ${rest.join(" ")}`);
  const taskId = parseTaskId(values["task-id"]);
  const { config } = loadConfig(values.config);
  const datasetPath = resolveDatasetPath(config, values.dataset);
  const task = loadTaskPublic(datasetPath, taskId, config);
  io.out(`${JSON.stringify(task, null, 2)}\n`);
  return OK;
}

async function commandList(args: string[], io: IO): Promise<number> {
  const { values, flags, rest } = takeOptions(
    args,
    ["sites", "out-dir", "limit", "dataset", "config"],
    ["one-per-template", "pending", "json"],
  );
  if (rest.length) throw new UsageError(`unrecognized arguments: ${rest.join(" ")}`);
  if (flags.pending && !values["out-dir"]) throw new UsageError("--pending requires --out-dir");
  const limit = values.limit !== null ? parsePositiveInt(values.limit, "--limit") : null;
  const { config } = loadConfig(values.config);
  const datasetPath = resolveDatasetPath(config, values.dataset);
  const { totalInDataset, tasks } = listTasksPublic(datasetPath, config, {
    sites: parseSitesList(values.sites),
    onePerTemplate: flags["one-per-template"],
    pendingOutDir: flags.pending ? values["out-dir"] : null,
    limit,
  });
  if (flags.json) {
    io.out(`${JSON.stringify(tasks, null, 2)}\n`);
    return OK;
  }
  io.out(`TASKS: ${tasks.length} (dataset: ${totalInDataset})\n`);
  io.out(`TASK_IDS: ${tasks.map((t) => t.task_id).join(",")}\n`);
  for (const task of tasks) {
    const tpl = task.intent_template_id !== undefined ? String(task.intent_template_id) : "-";
    const intentSingleLine = task.intent.replace(/\s+/g, " ");
    io.out(`${task.task_id}\t${task.sites.join(",") || "-"}\ttpl=${tpl}\t${task.start_urls[0]}\t${intentSingleLine}\n`);
  }
  return OK;
}

async function commandDoctor(args: string[], io: IO): Promise<number> {
  const { values, rest } = takeOptions(args, ["sites", "dataset", "config", "timeout-ms"]);
  if (rest.length) throw new UsageError(`unrecognized arguments: ${rest.join(" ")}`);
  const timeoutMs = values["timeout-ms"] !== null ? parsePositiveInt(values["timeout-ms"], "--timeout-ms") : 2500;
  const { config, path: configPath } = loadConfig(values.config);
  let ok = true;

  io.out(`CONFIG: ${configPath ?? "(default)"}\n`);

  try {
    const datasetPath = resolveDatasetPath(config, values.dataset);
    const { totalInDataset } = listTasksPublic(datasetPath, config, { limit: 0 });
    io.out(`DATASET: OK (${totalInDataset} tasks at ${datasetPath})\n`);
  } catch (error) {
    ok = false;
    io.out(`DATASET: MISSING (${error instanceof Error ? error.message : String(error)})\n`);
  }

  try {
    const uvxVersion = execFileSync("uvx", ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    io.out(`UVX: OK (${uvxVersion})\n`);
  } catch {
    io.out("UVX: MISSING (install uv/uvx to run webarena-verified eval-tasks)\n");
  }

  const freeGiB = freemem() / 1024 ** 3;
  const totalGiB = totalmem() / 1024 ** 3;
  const memHint = freeGiB < 2 ? " (low free RAM: stop unused site containers and run sequentially)" : "";
  io.out(`MEMORY: free=${freeGiB.toFixed(1)}GiB total=${totalGiB.toFixed(1)}GiB${memHint}\n`);

  const siteSummaries = inspectSiteConfigs(config, parseSitesList(values.sites));
  for (const summary of siteSummaries) {
    const probe = await probeUrl(summary.url, timeoutMs);
    if (!probe.reachable || summary.auth_mode === "invalid") ok = false;
    const reachText = probe.reachable ? `reachable (${probe.detail})` : `unreachable (${probe.detail})`;
    const authText = summary.auth_error ? `${summary.auth_mode} (${summary.auth_error})` : summary.auth_mode;
    io.out(`SITE ${summary.site}: url=${summary.url} reach=${reachText} auth=${authText}\n`);
  }

  return ok ? OK : 1;
}

async function commandReport(args: string[], io: IO): Promise<number> {
  const { values, rest } = takeOptions(args, ["output-dir", "out-dir", "format", "config"]);
  if (rest.length) throw new UsageError(`unrecognized arguments: ${rest.join(" ")}`);
  const outputDir = values["output-dir"] ?? values["out-dir"];
  if (!outputDir) throw new UsageError("--output-dir is required");
  const format = (values.format ?? "md").trim().toLowerCase();
  if (format !== "md" && format !== "json") {
    throw new UsageError(`Invalid --format "${values.format}" (expected md or json)`);
  }
  const { config } = loadConfig(values.config);
  const report = summarizeRunDir(outputDir, config);
  io.out(format === "json" ? `${JSON.stringify(report, null, 2)}\n` : formatReportMarkdown(report));
  return OK;
}

async function commandHtml(args: string[], io: IO): Promise<number> {
  const { values, rest } = takeOptions(args, ["output-dir", "out-dir", "notes", "config"]);
  if (rest.length) throw new UsageError(`unrecognized arguments: ${rest.join(" ")}`);
  const outputDir = values["output-dir"] ?? values["out-dir"];
  if (!outputDir) throw new UsageError("--output-dir is required");
  const { config } = loadConfig(values.config);
  io.out(`HTML_REPORT: ${writeHtmlReport(outputDir, config, values.notes)}\n`);
  return OK;
}

const TASK_SUPPLIED_START_OPTIONS = ["goal", "url", "har"] as const;

/** Removes --goal/--url/--har from start args when --task-id is used, returning cleaned args and ignored flags. */
export function stripTaskSuppliedStartOptions(args: string[]): { args: string[]; ignored: string[] } {
  const { values, rest } = takeOptions(args, [...TASK_SUPPLIED_START_OPTIONS]);
  const ignored = TASK_SUPPLIED_START_OPTIONS.filter((name) => values[name] !== null).map((name) => `--${name}`);
  return { args: rest, ignored };
}

export interface PreparedWebArenaSession {
  taskId: number;
  task: ReturnType<typeof loadTaskPublic>;
  taskDir: string;
  harPath: string;
  autoLoginTargets: ReturnType<typeof resolveAutoLoginTargets>;
  hooks: Hooks;
}

/** Prepares taskDir, run_meta, HAR path, auto-login hooks, and Magento bookmark reset for a WebArena task start. */
export function prepareWebArenaSession(
  taskIdRaw: string,
  outDirRaw: string | null,
  options?: {
    dataset?: string | null;
    config?: string | null;
    explicitAuth?: boolean;
    io?: IO;
    watch?: boolean;
    sessionId?: string;
  },
): PreparedWebArenaSession {
  const taskId = parseTaskId(taskIdRaw);
  const { config, path: configPath } = loadConfig(options?.config ?? null);
  const datasetPath = resolveDatasetPath(config, options?.dataset ?? null);
  const task = loadTaskPublic(datasetPath, taskId, config);
  const outDir = resolve(outDirRaw ?? config.output_dir ?? join(workspace.home(), "runs", "webarena", stamp()));
  const taskDir = join(outDir, String(taskId));
  mkdirSync(taskDir, { recursive: true, mode: 0o700 });
  updateRunMeta(outDir, datasetPath, task.sites);
  const harPath = uniqueHarPath(taskDir, config.trace_file_name);
  const autoLoginTargets = options?.explicitAuth ? [] : resolveAutoLoginTargets(config, task.sites);

  const meta: WebArenaSessionMeta = {
    task_id: taskId,
    out_dir: outDir,
    task_dir: taskDir,
    sites: task.sites,
    start_urls: task.start_urls,
    config_path: configPath,
    agent_response_file_name: config.agent_response_file_name,
    eval_result_file_name: config.eval_result_file_name,
    trace_file_name: config.trace_file_name,
    har_file_name: basename(harPath),
  };

  const beforeStartHooks: Array<
    (chromeState: session.State, attachedSid?: string) => Promise<StorageState | undefined>
  > = [];
  if (options?.watch) {
    beforeStartHooks.push(async (chromeState, attachedSid) => {
      spawnWatcher(chromeState, attachedSid ?? options.sessionId);
      return undefined;
    });
  }
  if (autoLoginTargets.length) {
    beforeStartHooks.push(async (chromeState) => await preAuthenticate(chromeState, autoLoginTargets));
  }

  const hooks: Hooks = {
    task: `webarena_${taskId}`,
    log: process.env.WIZ_BROWSER_LOG || join(taskDir, "wiz-browser.jsonl"),
    meta: { webarena: meta },
    ...(beforeStartHooks.length
      ? {
          beforeStart: async (chromeState, attachedSid) => {
            let authState: StorageState | undefined;
            for (const fn of beforeStartHooks) {
              const result = await fn(chromeState, attachedSid);
              if (result) authState = result;
            }
            return authState;
          },
        }
      : {}),
  };

  const silentIO: IO = { out: () => {}, err: () => {} };
  maybeResetShoppingAdminBookmarks(task.sites, options?.io ?? silentIO);
  return { taskId, task, taskDir, harPath, autoLoginTargets, hooks };
}

async function commandStart(args: string[], io: IO): Promise<number> {
  const cleaned = args.filter((a) => a !== "--run");
  const { values, rest } = takeOptions(cleaned, ["task-id", "out-dir", "dataset", "config"]);
  if (values["task-id"] === null) return startWatched(["do", ...cleaned], io);
  const { args: forwarded, ignored } = stripTaskSuppliedStartOptions(rest);
  if (ignored.length) {
    io.err(`WARNING: ignored ${ignored.join(", ")} (WebArena task supplies its own goal, start URL, and HAR path)\n`);
  }
  const sid = session.idFrom(forwarded);
  session.use(sid);
  if (session.load(sid)) {
    throw new CliExit("A session is active. Run: session close --status abandoned, or start another with --id");
  }
  const explicitAuth = forwarded.some((arg) => /^--auth(=|$)/.test(arg));
  const { taskId, task, taskDir, harPath, autoLoginTargets, hooks } = prepareWebArenaSession(
    values["task-id"],
    values["out-dir"],
    { dataset: values.dataset, config: values.config, explicitAuth, io, watch: false, sessionId: sid },
  );

  const hasItems = forwarded.some((arg) => /^--checklist(=|$)/.test(arg));
  const code = await startWatched(
    [
      "do",
      "--goal",
      task.intent,
      "--url",
      task.start_urls[0],
      "--har",
      harPath,
      ...(hasItems
        ? []
        : ["--checklist", JSON.stringify([{ id: "goal", what: task.intent, done_when: "The goal is achieved." }])]),
      ...forwarded,
    ],
    io,
    hooks,
  );
  const stillOpen = Boolean(session.load(sid));
  if (!stillOpen && existsSync(harPath)) {
    const traceName = (hooks.meta as { webarena?: WebArenaSessionMeta } | undefined)?.webarena?.trace_file_name;
    if (traceName) finalizeHar(taskDir, traceName);
  }
  if (code === OK || stillOpen) {
    io.out(`WEBARENA_TASK: id=${taskId} sites=${task.sites.join(",") || "none"} dir=${taskDir}\n`);
    if (task.start_urls.length > 1) io.out(`START_URLS: ${task.start_urls.join(" | ")}\n`);
    if (autoLoginTargets.length) {
      io.out(
        `AUTO_LOGIN: pre-authenticated ${autoLoginTargets.map((t) => `${t.site} (${t.mode})`).join(", ")} (cookies only; excluded from HAR)\n`,
      );
    }
  }
  return code;
}

/** After a finish: evaluates the task with --eval, else says how to. */
function afterFinish(meta: WebArenaSessionMeta, evaluate: boolean, verbose: boolean, io: IO): void {
  if (evaluate) {
    const rawEvalOut = runEvalTasks(
      { outputDir: meta.out_dir, taskIds: String(meta.task_id), configPath: meta.config_path, quiet: !verbose },
      io,
    );
    const summary = summarizeEvalResult(join(meta.task_dir, meta.eval_result_file_name));
    if (summary) io.out(`${summary}\n`);
    else if (!verbose && rawEvalOut.trim()) io.out(`${rawEvalOut.trimEnd()}\n`);
  } else {
    const cfgPart = meta.config_path ? ` --config ${meta.config_path}` : "";
    io.out(
      `EVAL_HINT: node research/webarena.ts eval --output-dir ${meta.out_dir} --task-ids ${meta.task_id}${cfgPart}\n`,
    );
  }
}

async function commandFinish(args: string[], io: IO): Promise<number> {
  const { values, flags, rest } = takeOptions(
    args,
    ["task-type", "wa-status", "retrieved-data", "error-details"],
    ["eval", "verbose"],
  );
  session.use(session.idFrom(rest));
  const state = session.load();
  const meta = state?.meta?.webarena as WebArenaSessionMeta | undefined;
  const hasWaOptions = Boolean(
    values["task-type"] ||
      values["wa-status"] ||
      values["retrieved-data"] ||
      values["error-details"] ||
      flags.eval ||
      flags.verbose,
  );

  if (!meta) {
    if (hasWaOptions) {
      throw new CliExit("Current session was not started with `research/webarena.ts do --task-id`");
    }
    return runCommand(["session", "close", ...rest], io);
  }

  // Allow abandoning an interrupted WebArena session cleanly without requiring a FinalAgentResponse.
  if (statusOption(rest) === "abandoned" && !hasWaOptions) {
    const code = await runCommand(["session", "close", ...rest], io);
    if (code === OK && meta.trace_file_name) {
      finalizeHar(meta.task_dir, meta.trace_file_name);
    }
    return code;
  }

  // Validate agent_response.json BEFORE closing Chrome so a malformed answer never loses the session.
  const response = validateAgentResponse({
    taskType: values["task-type"],
    status: values["wa-status"],
    retrievedDataRaw: values["retrieved-data"],
    errorDetails: values["error-details"],
  });

  const code = await runCommand(["session", "close", ...rest], io);
  if (code !== OK) return code;

  // The recorder flushed to this run's unique HAR file; put the newest per-run HAR under the canonical name eval expects.
  if (meta.trace_file_name) {
    finalizeHar(meta.task_dir, meta.trace_file_name);
  }

  // The reason for an error goes to the log, not the response: webarena-verified 1.2.3 never compares its value, yet
  // fails a response that holds it ("Extra keys") when the task's expected response names the key.
  const { error_details, ...submitted } = response;
  if (error_details && state) logOnce(state.log, "webarena_error_details", { error_details });

  mkdirSync(meta.task_dir, { recursive: true, mode: 0o700 });
  const responsePath = join(meta.task_dir, meta.agent_response_file_name);
  writeFileAtomic(responsePath, `${JSON.stringify(submitted, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
  io.out(`AGENT_RESPONSE: ${responsePath}\n`);

  afterFinish(meta, Boolean(flags.eval), Boolean(flags.verbose), io);
  return OK;
}

async function commandEval(args: string[], io: IO): Promise<number> {
  const { values, rest } = takeOptions(args, ["output-dir", "out-dir", "task-ids", "sites", "config"]);
  if (rest.length) throw new UsageError(`unrecognized arguments: ${rest.join(" ")}`);
  const outputDir = values["output-dir"] ?? values["out-dir"];
  if (!outputDir) throw new UsageError("--output-dir is required");
  const { path: configPath } = loadConfig(values.config);
  runEvalTasks({ outputDir, taskIds: values["task-ids"], sites: values.sites, configPath }, io);
  return OK;
}

const DEFAULT_SHOPPING_ADMIN_CONTAINER = "webarena_verified_shopping_admin";
const RESET_BOOKMARKS_SQL = "DELETE FROM ui_bookmark WHERE identifier = 'current'; SELECT ROW_COUNT();";

type ExecDocker = (file: string, args: string[]) => string;

const defaultExecDocker: ExecDocker = (file, args) =>
  execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/**
 * Clears Magento Admin's saved `ui_bookmark` (`identifier = 'current'`) rows so leftover grid filters,
 * visible columns, or sort state from an earlier arm or task cannot leak into the next WebArena run.
 */
export function resetShoppingAdminBookmarks(options?: {
  container?: string | null;
  allowMissing?: boolean;
  exec?: ExecDocker;
  onWarning?: (message: string) => void;
}): { container: string; deleted: number } | null {
  const container =
    options?.container || process.env.WEBARENA_SHOPPING_ADMIN_CONTAINER || DEFAULT_SHOPPING_ADMIN_CONTAINER;
  const exec = options?.exec ?? defaultExecDocker;
  try {
    const out = exec("docker", [
      "exec",
      container,
      "mysql",
      "-N",
      "-B",
      "-u",
      "magentouser",
      "-pMyPassword",
      "magentodb",
      "-e",
      RESET_BOOKMARKS_SQL,
    ]);
    const lastLine = out
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .at(-1);
    const parsed = lastLine ? Number.parseInt(lastLine, 10) : 0;
    return { container, deleted: Number.isFinite(parsed) && parsed >= 0 ? parsed : 0 };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const detail = `Failed to reset Magento ui_bookmark in container ${container}: ${message}`;
    if (options?.allowMissing) {
      options.onWarning?.(detail);
      return null;
    }
    throw new WebArenaError(detail);
  }
}

/**
 * Resets Magento Admin's `ui_bookmark` rows automatically before starting a `shopping_admin` task,
 * emitting `WARNING:` on failure without aborting the run.
 */
export function maybeResetShoppingAdminBookmarks(
  sites: string[],
  io: IO,
  resetFn: typeof resetShoppingAdminBookmarks = resetShoppingAdminBookmarks,
): { container: string; deleted: number } | null {
  if (!sites.some((s) => normalizeSiteKey(s) === "shopping_admin")) return null;
  const result = resetFn({
    allowMissing: true,
    onWarning: (msg) => {
      io.err(`WARNING: ${msg}\n`);
    },
  });
  if (result && result.deleted > 0) {
    io.out(`RESET_BOOKMARKS container=${result.container} deleted=${result.deleted}\n`);
  }
  return result;
}

const ENV_CTRL_PORT_BINDING = "8877/tcp";
const HTTP_PORT_BINDING = "80/tcp";

function extractHostPort(bindings: unknown): number | undefined {
  if (!Array.isArray(bindings)) return undefined;
  for (const entry of bindings) {
    if (!entry || typeof entry !== "object") continue;
    const raw = (entry as { HostPort?: unknown }).HostPort;
    if (typeof raw !== "string" && typeof raw !== "number") continue;
    const rawStr = String(raw).trim();
    if (!/^\d+$/.test(rawStr)) continue;
    const parsed = Number.parseInt(rawStr, 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function parseContainerPorts(raw: string): { port?: number; envCtrlPort?: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const entries = parsed as Record<string, unknown>;
  const envCtrlPort = extractHostPort(entries[ENV_CTRL_PORT_BINDING]);
  let port = extractHostPort(entries[HTTP_PORT_BINDING]);
  if (port === undefined) {
    for (const [key, bindings] of Object.entries(entries)) {
      if (key === ENV_CTRL_PORT_BINDING || !key.endsWith("/tcp")) continue;
      const hostPort = extractHostPort(bindings);
      if (hostPort !== undefined) {
        port = hostPort;
        break;
      }
    }
  }
  return {
    ...(port !== undefined ? { port } : {}),
    ...(envCtrlPort !== undefined ? { envCtrlPort } : {}),
  };
}

function portFromConfig(config: WebArenaConfig | undefined, site: string): number | undefined {
  const env = config?.environments[site];
  if (!env?.urls.length) return undefined;
  const idx = env.active_url_idx ?? 0;
  const rawUrl = env.urls[idx] ?? env.urls[0];
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (!/^\d+$/.test(parsed.port)) return undefined;
    const port = Number.parseInt(parsed.port, 10);
    return Number.isSafeInteger(port) && port > 0 ? port : undefined;
  } catch {
    return undefined;
  }
}

/** The host ports a site's container already binds, falling back to the configured URL port when there is no container. */
function sitePorts(
  site: string,
  container: string,
  exec: ExecDocker,
  config?: WebArenaConfig,
): { port?: number; envCtrlPort?: number } {
  let ports: { port?: number; envCtrlPort?: number } = {};
  try {
    const inspectOut = exec("docker", ["inspect", "--format", "{{json .HostConfig.PortBindings}}", container]);
    ports = parseContainerPorts(inspectOut);
  } catch {
    // Container may not exist yet; fall back to configured URL port if available.
  }
  if (ports.port === undefined) {
    const fallbackPort = portFromConfig(config, site);
    if (fallbackPort !== undefined) ports = { ...ports, port: fallbackPort };
  }
  return ports;
}

/** Runs `env start` for one site, keeping the ports its container already binds when there is one. */
function startSiteExec(site: string, exec: ExecDocker, ports: { port?: number; envCtrlPort?: number }): void {
  const startArgs = ["webarena-verified", "env", "start", "--site", site];
  if (ports.port !== undefined) startArgs.push("--port", String(ports.port));
  if (ports.envCtrlPort !== undefined) startArgs.push("--env-ctrl-port", String(ports.envCtrlPort));
  try {
    exec("uvx", startArgs);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new WebArenaError(`Failed to start WebArena site "${site}": ${message}`);
  }
}

function siteResult(site: string, container: string, ports: { port?: number; envCtrlPort?: number }) {
  return {
    site,
    container,
    ...(ports.port !== undefined ? { port: ports.port } : {}),
    ...(ports.envCtrlPort !== undefined ? { envCtrlPort: ports.envCtrlPort } : {}),
  };
}

/**
 * Recreates the Docker container for a WebArena site via `uvx webarena-verified env stop` + `env start`,
 * preserving existing host port bindings when the container currently exists.
 */
export function resetSiteContainer(
  site: string,
  options?: { exec?: ExecDocker; config?: WebArenaConfig },
): { site: string; container: string; port?: number; envCtrlPort?: number } {
  const normalizedSite = normalizeSiteKey(site);
  if (!SITES_BY_ID.has(normalizedSite)) {
    throw new WebArenaError(`Unknown WebArena site "${site}"`);
  }
  const container = `webarena_verified_${normalizedSite}`;
  const exec = options?.exec ?? defaultExecDocker;
  const ports = sitePorts(normalizedSite, container, exec, options?.config);

  try {
    exec("uvx", ["webarena-verified", "env", "stop", "--site", normalizedSite]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new WebArenaError(`Failed to stop WebArena site "${normalizedSite}": ${message}`);
  }
  startSiteExec(normalizedSite, exec, ports);
  return siteResult(normalizedSite, container, ports);
}

/** Starts a WebArena site's container via `env start` (no stop): the start half of a reset, for a site that is down. */
export function startSiteContainer(
  site: string,
  options?: { exec?: ExecDocker; config?: WebArenaConfig },
): { site: string; container: string; port?: number; envCtrlPort?: number } {
  const normalizedSite = normalizeSiteKey(site);
  if (!SITES_BY_ID.has(normalizedSite)) {
    throw new WebArenaError(`Unknown WebArena site "${site}"`);
  }
  const container = `webarena_verified_${normalizedSite}`;
  const exec = options?.exec ?? defaultExecDocker;
  const ports = sitePorts(normalizedSite, container, exec, options?.config);
  startSiteExec(normalizedSite, exec, ports);
  return siteResult(normalizedSite, container, ports);
}

async function commandResetBookmarks(args: string[], io: IO): Promise<number> {
  const { values, rest } = takeOptions(args, ["container"]);
  if (rest.length) throw new UsageError(`unrecognized arguments: ${rest.join(" ")}`);
  const result = resetShoppingAdminBookmarks({ container: values.container, allowMissing: false });
  if (result) io.out(`RESET_BOOKMARKS container=${result.container} deleted=${result.deleted}\n`);
  return OK;
}

async function commandResetSite(args: string[], io: IO): Promise<number> {
  const { values, rest } = takeOptions(args, ["site", "config"]);
  if (rest.length) throw new UsageError(`unrecognized arguments: ${rest.join(" ")}`);
  const site = values.site?.trim();
  if (!site) throw new UsageError("--site is required");
  const { config } = loadConfig(values.config);
  const res = resetSiteContainer(site, { config });
  const portPart = res.port !== undefined ? ` port=${res.port}` : "";
  const ctrlPart = res.envCtrlPort !== undefined ? ` env_ctrl_port=${res.envCtrlPort}` : "";
  io.out(`RESET_SITE site=${res.site} container=${res.container}${portPart}${ctrlPart}\n`);
  return OK;
}

/** Starts a site's container when it is not reachable yet; a reachable site is left as it is. */
async function commandStartSite(args: string[], io: IO): Promise<number> {
  const { values, rest } = takeOptions(args, ["site", "config", "timeout-ms"]);
  if (rest.length) throw new UsageError(`unrecognized arguments: ${rest.join(" ")}`);
  const site = values.site?.trim();
  if (!site) throw new UsageError("--site is required");
  const timeoutMs = values["timeout-ms"] !== null ? parsePositiveInt(values["timeout-ms"], "--timeout-ms") : 2500;
  const { config } = loadConfig(values.config);
  const [summary] = inspectSiteConfigs(config, [site]);
  if (summary) {
    const probe = await probeUrl(summary.url, timeoutMs);
    if (probe.reachable) {
      io.out(`SITE_RUNNING site=${summary.site} url=${summary.url}\n`);
      return OK;
    }
  }
  const res = startSiteContainer(site, { config });
  const portPart = res.port !== undefined ? ` port=${res.port}` : "";
  const ctrlPart = res.envCtrlPort !== undefined ? ` env_ctrl_port=${res.envCtrlPort}` : "";
  io.out(`START_SITE site=${res.site} container=${res.container}${portPart}${ctrlPart}\n`);
  return OK;
}

export const COMMANDS: Record<string, (args: string[], io: IO) => Promise<number>> = {
  info: commandInfo,
  list: commandList,
  doctor: commandDoctor,
  report: commandReport,
  html: commandHtml,
  do: commandStart,
  start: commandStart,
  finish: commandFinish,
  session: async (args: string[], io: IO) =>
    args[0] === "close" ? commandFinish(args.slice(1), io) : runCommand(["session", ...args], io),
  eval: commandEval,
  "reset-bookmarks": commandResetBookmarks,
  "reset-site": commandResetSite,
  "start-site": commandStartSite,
};
