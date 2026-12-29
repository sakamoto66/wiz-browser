/** Subcommands that describe tasks, check the setup, and report on a run directory without changing it. */

import { execFileSync } from "node:child_process";
import { freemem, totalmem } from "node:os";
import { UsageError } from "../../src/args.ts";
import type { IO } from "../../src/cli.ts";
import { OK } from "../../src/commands/context.ts";
import { loadCohortIndex } from "./cohorts.ts";
import { inspectSiteConfigs, loadConfig } from "./config.ts";
import { listTasksPublic, loadTaskPublic, resolveDatasetPath } from "./dataset.ts";
import { configuredWikipediaDataDir } from "./docker.ts";
import { writeHtmlReport } from "./html.ts";
import { parsePositiveInt, parseSitesList, parseTaskId, takeOptions } from "./options.ts";
import { formatReportMarkdown, summarizeRunDir } from "./report.ts";
import { probeUrl } from "./site-commands.ts";

export async function commandInfo(args: string[], io: IO): Promise<number> {
  const { values, rest } = takeOptions(args, ["task-id", "dataset", "config"]);
  if (rest.length) throw new UsageError(`unrecognized arguments: ${rest.join(" ")}`);
  const taskId = parseTaskId(values["task-id"]);
  const { config } = loadConfig(values.config);
  const datasetPath = resolveDatasetPath(config, values.dataset);
  const task = loadTaskPublic(datasetPath, taskId, config);
  io.out(`${JSON.stringify(task, null, 2)}\n`);
  return OK;
}

export async function commandList(args: string[], io: IO): Promise<number> {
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

export async function commandDoctor(args: string[], io: IO): Promise<number> {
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
    const extraText =
      summary.site === "wikipedia"
        ? ` data_dir=${configuredWikipediaDataDir(config) ?? "(unset; set WEBARENA_WIKIPEDIA_DATA_DIR to auto-start)"}`
        : "";
    io.out(`SITE ${summary.site}: url=${summary.url} reach=${reachText} auth=${authText}${extraText}\n`);
  }

  return ok ? OK : 1;
}

export async function commandReport(args: string[], io: IO): Promise<number> {
  const { values, rest } = takeOptions(args, ["output-dir", "out-dir", "format", "config", "dataset", "studied-tasks"]);
  if (rest.length) throw new UsageError(`unrecognized arguments: ${rest.join(" ")}`);
  const outputDir = values["output-dir"] ?? values["out-dir"];
  if (!outputDir) throw new UsageError("--output-dir is required");
  const format = (values.format ?? "md").trim().toLowerCase();
  if (format !== "md" && format !== "json") {
    throw new UsageError(`Invalid --format "${values.format}" (expected md or json)`);
  }
  const { config } = loadConfig(values.config);
  const cohorts = loadCohortIndex({
    config,
    datasetPath: values.dataset,
    studiedTasksPath: values["studied-tasks"],
  });
  const report = summarizeRunDir(outputDir, config, { cohorts });
  io.out(format === "json" ? `${JSON.stringify(report, null, 2)}\n` : formatReportMarkdown(report));
  return OK;
}

export async function commandHtml(args: string[], io: IO): Promise<number> {
  const { values, rest } = takeOptions(args, ["output-dir", "out-dir", "notes", "config"]);
  if (rest.length) throw new UsageError(`unrecognized arguments: ${rest.join(" ")}`);
  const outputDir = values["output-dir"] ?? values["out-dir"];
  if (!outputDir) throw new UsageError("--output-dir is required");
  const { config } = loadConfig(values.config);
  io.out(`HTML_REPORT: ${writeHtmlReport(outputDir, config, values.notes)}\n`);
  return OK;
}
