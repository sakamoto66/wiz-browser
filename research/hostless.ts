/** Runs tasks/ with the agent alone (Jev and, when its key is set, the Layer 4 helper), judged by each task's verify(). */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runAgent } from "../src/agent/index.ts";
import { Browser } from "../src/browser/index.ts";
import { describeError, stamp } from "../src/core/format.ts";
import { gitState, Recorder, summarize } from "../src/core/metrics.ts";
import { createHelperFromEnv } from "../src/policies/helper.ts";
import { JevPolicy } from "../src/policies/jev.ts";
import { listTasks, loadTask } from "./tasks.ts";

const ROOT = process.cwd();

async function run(name: string, folder: string) {
  const recorder = new Recorder(join(folder, `${name}.jsonl`));
  const started = performance.now();
  const policy = new JevPolicy();
  const helper = createHelperFromEnv();
  let browser: Browser | null = null;
  let outcome = "ERROR";
  let detail: string | null = null;
  let verified = false;
  try {
    const task = await loadTask(name, ROOT);
    browser = await Browser.open(task.startUrl(ROOT), { headless: true });
    recorder.event("run_start", { task: name, goal: task.GOAL, policy: policy.name, git: gitState() });
    const plan = { goal: task.GOAL, values: [] };
    const result = await runAgent(browser, policy, plan, recorder, undefined, { helper });
    outcome = result.outcome;
    detail = result.detail;
    verified = (await task.verify(browser)).success === true;
  } catch (error) {
    detail = describeError(error);
  } finally {
    await browser?.close();
    await policy.close?.();
    await helper?.close?.();
  }
  const usage = summarize(recorder.calls);
  const seconds = Math.round((performance.now() - started) / 100) / 10;
  const row = { task: name, verified, outcome, detail, seconds, ...usage };
  recorder.event("run_end", row);
  recorder.close();
  console.log(`${verified ? "ok" : "ng"} ${name} ${outcome} ${seconds}s ${detail ?? ""}`);
  return row;
}

const { values } = parseArgs({
  options: { tasks: { type: "string" }, parallel: { type: "string", default: "3" } },
});
const names = values.tasks ? values.tasks.split(",") : listTasks(ROOT);
const folder = join(ROOT, "runs", `hostless-${stamp()}`);
const queue = [...names];
const rows: Awaited<ReturnType<typeof run>>[] = [];
await Promise.all(
  Array.from({ length: Math.max(1, Number(values.parallel)) }, async () => {
    for (let name = queue.shift(); name; name = queue.shift()) rows.push(await run(name, folder));
  }),
);
rows.sort((a, b) => a.task.localeCompare(b.task));
writeFileSync(join(folder, "results.json"), `${JSON.stringify(rows, null, 2)}\n`);
console.log(`${rows.filter((r) => r.verified).length}/${rows.length} verified. Results: ${folder}`);
