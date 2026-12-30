/** Bare task names: the files in tasks/, verified independently by their verify(). */

import { join, resolve } from "node:path";
import { listTasks, loadTask, type Task } from "../../tasks.ts";
import { oracleForResearch, taskDescription } from "../../train/oracle.ts";
import { researchStartUrl } from "../../wiz-browser.ts";
import { multiSessionLines, readSessions, runCleanLines, runCleanOf, taskVerifiedOf } from "../sessions.ts";
import { list } from "../shared.ts";
import type { Job, Json, TaskSource } from "../types.ts";

const TASK_NAME = /^[\p{L}\p{N}_-]+$/u;

const loaded = new Map<string, Task>();

function runsOf(jobs: Job[], rows: Json[]): Json[] {
  const tasks = new Set(jobs.map((job) => job.task));
  return rows.filter((row) => tasks.has(row.task));
}

export const researchSource: TaskSource = {
  kind: "research",
  prefix: null,
  label: "research",
  repeatable: true,

  list: () => listTasks(),
  parse(name, known) {
    if (!TASK_NAME.test(name) || !known.has(name)) {
      throw new Error(`Unknown task: ${name} (run from the repository root)`);
    }
    return { spec: name, task: name, kind: "research", data: {} };
  },

  // What a user of the wiz-browser skill would ask: no task name, no research instructions.
  async load(job) {
    loaded.set(job.task, await loadTask(job.task));
  },
  prompt(job, _out, env) {
    const task = loaded.get(job.task);
    if (!task) throw new Error(`Task not loaded: ${job.task}`);
    const url = researchStartUrl(task.startUrl(process.cwd()), process.cwd(), env.WIZ_BROWSER_RESEARCH_BASE_URL);
    return (
      `Use wiz-browser. ${task.GOAL} Start page: ${url} ` +
      "Use a new temporary session. I cannot answer questions or sign in while you work. " +
      "If approved playbooks are available for this site, check and use them via browser_playbook / browser_do."
    );
  },
  site(job) {
    const task = loaded.get(job.task);
    if (!task) throw new Error(`Task not loaded: ${job.task}`);
    return { id: task.SITE, startUrl: task.startUrl(process.cwd()) };
  },
  goal(job) {
    const task = loaded.get(job.task);
    if (!task) throw new Error(`Task not loaded: ${job.task}`);
    return task.GOAL;
  },
  oracle(job, _attemptOut, attemptRow) {
    const task = loaded.get(job.task);
    if (!task) throw new Error(`Task not loaded: ${job.task}`);
    return oracleForResearch(task, attemptRow, taskDescription(job.task));
  },
  // The fixtures' server takes a new port at each start, so their site memory is keyed by name instead of by address.
  env: (job) => ({ WIZ_BROWSER_TASK: job.task, WIZ_BROWSER_MEMORY_SITE: "research-fixtures" }),
  // verify() must stay independent: the host is not to read the tasks or the pages' sources. The workspace deny
  // below is read only by hosts with settings (Claude), so the same names are given again as a guard that every
  // host enforces its own way. `folders` and `runFolders` block path tools on both the checkout and the run's copy,
  // while `commandOnly` patterns block any shell command naming tasks/ or research/ without rejecting HTTP start URLs
  // passed to `browser_do` or playbook IDs passed to `browser_playbook`.
  guard: () => ({
    files: [],
    folders: [resolve("tasks"), resolve("research")],
    runFolders: ["tasks", "research"],
    commandFolders: [resolve("tasks"), resolve("research")],
    commands: [
      { regex: "(^|[\\s/'\"=<>])tasks(/|$|[\\s'\"&;|<>])", glob: "tasks/", commandOnly: true },
      { regex: "(^|[\\s/'\"=<>])research(/|$|[\\s'\"&;|<>])", glob: "research/", commandOnly: true },
    ],
  }),
  workspace: () => ({
    skills: [],
    command: "research/wiz-browser.ts",
    web: true,
    // It needs only the MCP tools: with a shell or a web fetch it can read a page's script over the fixture server,
    // and the paths of the checkout are outside the run directory, so they are denied by their absolute names too.
    deny: [
      "Read(./tasks/**)",
      "Read(./research/**)",
      `Read(/${resolve("tasks")}/**)`,
      `Read(/${resolve("research")}/**)`,
      "Bash",
      "WebFetch",
    ],
  }),
  logs: (job, home) => list(join(home, "runs")).map((stamp) => join(home, "runs", stamp, `${job.task}.jsonl`)),
  sessions: (job, home) => readSessions(home, job.task),
  fixtures: () => ["tasks/fixtures", "research/sites"],

  afterAll(jobs, rows) {
    const runs = runsOf(jobs, rows);
    return [...runCleanLines(runs), ...multiSessionLines(runs)];
  },
  verify: (row) => ({ verdict: taskVerifiedOf(row) === true ? "ok" : "ng" }),
  resultLine: (row) =>
    `verified=${row.verified} task_verified=${taskVerifiedOf(row)} run_clean=${runCleanOf(row)} status=${row.status}`,
};
