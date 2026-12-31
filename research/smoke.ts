/** Harness smoke test: the fixed script, no model. Agent runs go through research/wiz-browser.ts. */

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Budget, GOAL_REPORTED, runAgent } from "../src/agent/index.ts";
import { Browser } from "../src/browser/index.ts";
import { describeError, show, stamp } from "../src/core/format.ts";
import { gitState, Recorder, summarize } from "../src/core/metrics.ts";
import type { Plan, Verdict } from "../src/core/types.ts";
import { ScriptedPolicy } from "../src/policies/scripted.ts";
import { listTasks, loadTask, type Task } from "./tasks.ts";

const ROOT = process.cwd();

/** Tasks whose startUrl is intentionally unreachable/canvas-only and require planner URL replanning (tested in vitest). */
const REPLAN_ONLY_TASKS = new Set(["canvas_seats", "item_moved"]);

interface Options {
  headed: boolean;
  maxActions: number;
  maxDecisions: number;
}

/** Why a task is skipped in `--all` scripted smoke mode, or null when it runs standalone. */
export function skipReason(taskName: string, task: Task, includeRemote: boolean, root = ROOT): string | null {
  const url = task.startUrl(root);
  if (!includeRemote && !url.startsWith("file://")) return "remote";
  if (REPLAN_ONLY_TASKS.has(taskName)) return "replan-only";
  if (
    !task.SCRIPT.length ||
    task.SCRIPT.every((step) => step.operation === "SCROLL_DOWN" || step.operation === "BLOCKED")
  ) {
    return "scan-or-replan";
  }
  return null;
}

async function runOnce(taskName: string, task: Task, repeat: number, folder: string, options: Options) {
  const recorder = new Recorder(join(folder, `${taskName}-scripted-${repeat}.jsonl`));
  let browser: Browser | null = null;
  let result: Record<string, unknown> = { status: "error", reason: null };
  let verdict: Verdict = { success: false, evidence: null };
  try {
    const policy = new ScriptedPolicy(task.SCRIPT, task.ASKS);
    browser = await Browser.open(task.startUrl(ROOT), { headless: !options.headed });
    recorder.event("run_start", {
      task: taskName,
      goal: task.GOAL,
      policy: "scripted",
      repeat,
      config: policy.config(),
      chrome: browser.version,
      git: gitState(),
      started_at: new Date().toISOString(),
    });
    const plan: Plan = { goal: task.GOAL, values: [] };
    const { page: _page, ...outcome } = await runAgent(
      browser,
      policy,
      plan,
      recorder,
      new Budget(options.maxActions, options.maxDecisions),
    );
    result = { ...outcome, status: outcome.outcome === GOAL_REPORTED ? "done" : "blocked" };
    verdict = await task.verify(browser);
  } catch (error) {
    // A failed run is data: keep it and move to the next one.
    result = { ...result, reason: describeError(error) };
  } finally {
    await browser?.close();
  }
  const summary = summarize(recorder.calls);
  recorder.event("run_end", { ...result, verified: verdict.success, evidence: verdict.evidence, ...summary });
  recorder.close();
  const reason = result.reason || result.detail || null;
  console.log(`${taskName}#${repeat}: ${result.status} verified=${show(verdict.success)} reason=${show(reason)}`);
  return verdict.success === true;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      task: { type: "string" },
      tasks: { type: "string" },
      all: { type: "boolean", default: false },
      "include-remote": { type: "boolean", default: false },
      repeat: { type: "string", default: "1" },
      headed: { type: "boolean", default: false },
      "max-actions": { type: "string", default: String(Budget.MAX_ACTIONS) },
      "max-decisions": { type: "string", default: String(Budget.MAX_DECISIONS) },
    },
  });

  const requested = values.task
    ? [values.task]
    : values.tasks
      ? values.tasks
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : values.all
        ? listTasks(ROOT)
        : [];
  if (!requested.length) throw new Error("Pass --task NAME, --tasks A,B, or --all");

  const targets: { name: string; task: Task }[] = [];
  const skipped: string[] = [];
  for (const name of requested) {
    const task = await loadTask(name, ROOT);
    if (values.all && !values.task && !values.tasks) {
      const reason = skipReason(name, task, values["include-remote"] ?? false, ROOT);
      if (reason) {
        skipped.push(`${name} (${reason})`);
        continue;
      }
    }
    targets.push({ name, task });
  }

  const folder = join(ROOT, "runs", stamp());
  const options: Options = {
    headed: values.headed ?? false,
    maxActions: Number(values["max-actions"]),
    maxDecisions: Number(values["max-decisions"]),
  };
  const passed: boolean[] = [];
  for (const { name, task } of targets) {
    for (let repeat = 1; repeat <= Number(values.repeat); repeat++) {
      passed.push(await runOnce(name, task, repeat, folder, options));
    }
  }
  if (skipped.length) {
    console.log(`Skipped ${skipped.length} non-standalone tasks: ${skipped.join(", ")}`);
  }
  console.log(`${passed.filter(Boolean).length}/${passed.length} verified. Logs: ${folder}`);
  return passed.length > 0 && passed.every(Boolean) ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    },
  );
}
