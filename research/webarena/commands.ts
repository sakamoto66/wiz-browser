/** Subcommand handlers for the WebArena-Verified research wrapper: the dispatch table, and start, finish and eval. */

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { UsageError } from "../../src/args.ts";
import type { IO } from "../../src/cli.ts";
import { CliExit, OK } from "../../src/commands/context.ts";
import { writeFileAtomic } from "../../src/core/fs.ts";
import { logOnce } from "../../src/core/metrics.ts";
import * as session from "../../src/storage/session.ts";
import { runCommand } from "../cli/run.ts";
import { startWatched } from "../session-reaper.ts";
import { loadConfig } from "./config.ts";
import { afterFinish, runEvalTasks } from "./eval.ts";
import { finalizeHar } from "./har-trim.ts";
import { commandDoctor, commandHtml, commandInfo, commandList, commandReport } from "./info-commands.ts";
import { statusOption, takeOptions } from "./options.ts";
import { validateAgentResponse } from "./response.ts";
import { prepareWebArenaSession, stripTaskSuppliedStartOptions, type WebArenaSessionMeta } from "./session-start.ts";
import { commandResetBookmarks, commandResetSite, commandStartSite } from "./site-commands.ts";

export {
  maybeResetShoppingAdminBookmarks,
  resetShoppingAdminBookmarks,
  resetSiteContainer,
  startSiteContainer,
} from "./docker.ts";
export {
  type PreparedWebArenaSession,
  prepareWebArenaSession,
  stripTaskSuppliedStartOptions,
} from "./session-start.ts";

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
