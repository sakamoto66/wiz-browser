/**
 * Runs tasks/ with `browser_do` `hostless: true` (Jev and the helper LLM, no host agent), judged by each task's
 * verify(). Each task runs in a process of its own.
 */

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { stamp } from "../src/core/format.ts";
import { isolate, runHostless } from "./lib/hostless.ts";
import { listTasks, loadTask } from "./tasks.ts";
import { acquireResearchWeb } from "./web.ts";
import { researchStartUrl } from "./wiz-browser.ts";

const ROOT = process.cwd();

const { values } = parseArgs({
  options: {
    tasks: { type: "string" },
    parallel: { type: "string", default: "3" },
    one: { type: "string" },
    out: { type: "string" },
  },
});

/** The child process: one task, its row written to OUT/NAME.json. */
async function runOne(name: string, folder: string): Promise<void> {
  const task = await loadTask(name, ROOT);
  // Served over HTTP as in a host batch, so both meet the same pages.
  const url = researchStartUrl(task.startUrl(ROOT), ROOT);
  isolate();
  const log = join(folder, `${name}.jsonl`);
  const hooks = { task: name, log, verify: (browser: Parameters<typeof task.verify>[0]) => task.verify(browser) };
  const run = await runHostless({ url, goal: task.GOAL }, hooks);
  const row = { task: name, ...run };
  writeFileSync(join(folder, `${name}.json`), JSON.stringify(row));
  console.log(`${row.verified ? "ok" : "ng"} ${name} ${row.outcome} ${row.seconds}s ${row.detail ?? ""}`);
}

function child(name: string, folder: string): Promise<void> {
  return new Promise((done) => {
    const script = fileURLToPath(import.meta.url);
    spawn(process.execPath, [script, "--one", name, "--out", folder], { stdio: "inherit" }).on("close", () => done());
  });
}

async function runAll(): Promise<void> {
  const names = values.tasks ? values.tasks.split(",") : listTasks(ROOT);
  const folder = resolve(ROOT, "runs", `hostless-${stamp()}`);
  mkdirSync(folder, { recursive: true });
  const web = await acquireResearchWeb(ROOT);
  process.env.WIZ_BROWSER_RESEARCH_BASE_URL = web.base;
  const queue = [...names];
  await Promise.all(
    Array.from({ length: Math.max(1, Number(values.parallel)) }, async () => {
      for (let name = queue.shift(); name; name = queue.shift()) await child(name, folder);
    }),
  );
  await web.release();
  const rows = names.map((name) => {
    try {
      return JSON.parse(readFileSync(join(folder, `${name}.json`), "utf8"));
    } catch {
      return { task: name, verified: false, outcome: "crash", providers: {} };
    }
  });
  rows.sort((a, b) => a.task.localeCompare(b.task));
  writeFileSync(join(folder, "results.json"), `${JSON.stringify(rows, null, 2)}\n`);
  console.log(`${rows.filter((r) => r.verified).length}/${rows.length} verified. Results: ${folder}`);
}

if (values.one) await runOne(values.one, values.out ?? ".");
else await runAll();
