/** Runs the external webarena-verified evaluator on a run's output, and reports the score after a finish. */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { IO } from "../../src/cli.ts";
import { CliExit } from "../../src/commands/context.ts";
import { loadConfig } from "./config.ts";
import { materializeHar } from "./har.ts";
import type { WebArenaSessionMeta } from "./session-start.ts";

export function runEvalTasks(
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

/** After a finish: evaluates the task with --eval, else says how to. */
export function afterFinish(meta: WebArenaSessionMeta, evaluate: boolean, verbose: boolean, io: IO): void {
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
