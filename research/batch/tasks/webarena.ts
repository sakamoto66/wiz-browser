/** WebArena-Verified tasks: IDs from the dataset, verified by webarena.ts eval — the same verify() verdict, judged from the eval score. */

import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { writeFileAtomic } from "../../../src/core/fs.ts";
import { scoreFailed, scoreOf } from "../../progress/board.ts";
import { oracleForWebArena } from "../../train/oracle.ts";
import { answerOf } from "../../webarena/answer.ts";
import { loadConfig } from "../../webarena/config.ts";
import type { Deps, Job, Json, TaskGuard, TaskSource } from "../types.ts";

const WEBARENA_ID = /^\d+$/;
/** Static/read-only WebArena sites that hold no per-task mutable state and need not be recreated on --reset-serial. */
const READ_ONLY_SITES = new Set(["wikipedia", "map"]);
/** Sites that must run one task at a time even without --serial (shared admin grid state or heavy RAM footprint). */
const EXCLUSIVE_SITES = new Set(["shopping_admin", "gitlab"]);

/** The folder of a WebArena run's log and score, one per task in the batch's out. */
export const webarenaDir = (out: string, task: string): string => join(out, task.slice("webarena_".length));

interface WebArenaData {
  id: number;
}

/** `webarena/ID`, the selector and spec of a WebArena-Verified task. */
const webarenaSpec = (id: number) => `webarena/${id}`;

const idOf = (job: Job) => (job.data as WebArenaData).id;

const loaded = new Map<number, ReturnType<Deps["webarenaTask"]>>();

function taskOf(job: Job) {
  const task = loaded.get(idOf(job));
  if (!task) throw new Error(`Task not loaded: ${job.task}`);
  return task;
}

/**
 * How the answer is to be given. WebArena-Verified scores a structured response, which every agent it measures is told
 * the shape of; it is part of the request, not an instruction on how to use wiz-browser.
 */
const ANSWER_FORMAT =
  "End your last message with the answer as one JSON object on a single line: " +
  '{"task_type": "RETRIEVE" | "MUTATE" | "NAVIGATE", "status": "SUCCESS" | "ACTION_NOT_ALLOWED_ERROR" | ' +
  '"PERMISSION_DENIED_ERROR" | "NOT_FOUND_ERROR" | "DATA_VALIDATION_ERROR" | "UNKNOWN_ERROR", ' +
  '"retrieved_data": array or null}. ' +
  "task_type is NAVIGATE when showing a page is the goal, RETRIEVE when the answer is values, MUTATE when data is " +
  "changed. retrieved_data holds only the values asked for, for a RETRIEVE that succeeded, and is null otherwise. " +
  "When the task asks for an object with keys or a list of objects, each entry of retrieved_data is such an object " +
  "(one object is an array holding it). " +
  "When the items asked for do not exist the status is NOT_FOUND_ERROR; a count of zero is SUCCESS with [0].";

function resetBookmarks(deps: Deps): void {
  if (!deps.resetWebArenaBookmarks) return;
  const result = deps.resetWebArenaBookmarks();
  if (!result) {
    deps.out("WARNING: could not reset Magento ui_bookmark (container missing or docker exec failed); continuing");
    return;
  }
  if (result.deleted > 0) {
    deps.out(`RESET_BOOKMARKS container=${result.container} deleted=${result.deleted}`);
  }
}

function runsOf(jobs: Job[], rows: Json[]): Json[] {
  const tasks = new Set(jobs.map((job) => job.task));
  return rows.filter((row) => tasks.has(row.task));
}

function guardOf(env: Record<string, string>, out: string): TaskGuard {
  const secrets = [env.WEBARENA_DATASET, env.WEBARENA_CONFIG].filter(Boolean) as string[];
  const otherRuns = [
    resolve("state"),
    join(homedir(), ".wiz-browser", "state"),
    join(homedir(), ".wiz-browser", "runs"),
  ];
  return {
    files: secrets,
    folders: [...otherRuns, out],
    commandFolders: otherRuns,
    commands: [
      { regex: "webarena-verified.*\\.json", glob: "webarena-verified*.json" },
      { regex: "eval_result\\.json", glob: "eval_result.json" },
    ],
  };
}

export const webarenaSource: TaskSource = {
  kind: "webarena",
  prefix: "webarena",
  label: "WebArena",
  repeatable: false,

  list: (deps) => deps.webarenaIds().map(String),
  parse(name, known) {
    if (!WEBARENA_ID.test(name) || !known.has(String(Number(name)))) {
      throw new Error(`Unknown WebArena task ID: ${name}`);
    }
    const id = Number(name);
    return { spec: webarenaSpec(id), task: `webarena_${id}`, kind: "webarena", data: { id } };
  },

  async load(job, deps) {
    loaded.set(idOf(job), deps.webarenaTask(idOf(job)));
  },
  // What an MCP-only user of wiz-browser would ask: no task ID, no research instructions.
  prompt(job) {
    const { intent, startUrls } = taskOf(job);
    const [first, ...others] = startUrls;
    const more = others.length ? `Other pages for this task: ${others.join(" ")} ` : "";
    return (
      `Use wiz-browser. ${intent} Start page: ${first} ${more}` +
      "Use a new temporary session and close it when you finish. I cannot answer questions or sign in while you work. " +
      "If approved playbooks are available for this site, check and use them via browser_playbook / browser_do. " +
      ANSWER_FORMAT
    );
  },
  goal(job) {
    return taskOf(job).intent;
  },
  oracle(job, attemptOut, attemptRow) {
    const id = idOf(job);
    const { dataset, config } = taskOf(job);
    let evalFile = "eval_result.json";
    try {
      evalFile = loadConfig(config).config.eval_result_file_name;
    } catch {
      // Fall back to default filename when custom config is unavailable.
    }
    return oracleForWebArena(id, attemptOut, attemptRow, dataset, evalFile);
  },
  env(job, { out }) {
    const { dataset, config } = taskOf(job);
    return {
      WIZ_BROWSER_WEBARENA_TASK: String(idOf(job)),
      WIZ_BROWSER_WEBARENA_OUT: out,
      WEBARENA_DATASET: dataset,
      ...(config ? { WEBARENA_CONFIG: config } : {}),
    };
  },
  workspace: () => ({
    skills: [],
    command: "research/webarena-wiz-browser.ts",
    deny: ["Read(./tasks/**)", "Read(./research/**)"],
  }),
  afterRun(job, out, said) {
    const dir = join(out, String(idOf(job)));
    const path = join(dir, taskOf(job).responseFile);
    const answer = answerOf(said);
    // An earlier run's score is not this run's either: a run without an answer is not scored, so it would stay.
    rmSync(join(dir, "eval_result.json"), { force: true });
    if (answer) {
      // Written whole, so an interrupted write never leaves a partial answer behind.
      writeFileAtomic(path, `${JSON.stringify(answer, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
    } else {
      // An earlier, interrupted run's answer is not this run's.
      rmSync(path, { force: true });
    }
    return { answered: Boolean(answer) };
  },
  logs: (job, _home, out) => [join(out, String(idOf(job)), "wiz-browser.jsonl")],
  guard: (_job, env, out) => guardOf(env, out),

  mustRunExclusively: (job, deps) =>
    Boolean(deps.webarenaTaskSites?.(idOf(job)).some((site) => EXCLUSIVE_SITES.has(site))),
  exclusiveNotes(jobs, deps) {
    const sites = new Set(jobs.flatMap((job) => deps.webarenaTaskSites?.(idOf(job)) ?? []));
    const notes: string[] = [];
    if (sites.has("shopping_admin")) {
      notes.push("NOTE: running shopping_admin tasks sequentially to prevent Magento ui_bookmark cross-contamination");
    }
    if (sites.has("gitlab")) {
      notes.push("NOTE: running gitlab tasks sequentially to avoid memory pressure on heavy containers");
    }
    return notes;
  },
  beforeAll(jobs, deps) {
    // The batch has its turn now: start each site it needs that is not reachable yet, before any run aims at it.
    const sites = [...new Set(jobs.flatMap((job) => deps.webarenaTaskSites?.(idOf(job)) ?? []))];
    const needed = new Set(sites);
    const unused = (deps.listRunningWebArenaSites?.() ?? []).filter((site) => !needed.has(site));
    if (unused.length > 0) {
      const keepFlag = sites.length > 0 ? ` --keep ${sites.join(",")}` : "";
      deps.out(
        `WARNING: unused WebArena container(s) running (${unused.join(", ")}); stop them to free RAM: node research/webarena.ts stop-site --unused${keepFlag}`,
      );
    }
    for (const site of sites) {
      if (!deps.startWebArenaSite) continue;
      try {
        deps.startWebArenaSite(site);
        deps.out(`START_SITE site=${site}`);
      } catch (error) {
        deps.out(
          `WARNING: could not start ${site} before the runs: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const hasShoppingAdmin = deps.webarenaTaskSites
      ? jobs.some((job) => deps.webarenaTaskSites?.(idOf(job)).includes("shopping_admin"))
      : true;
    if (hasShoppingAdmin) resetBookmarks(deps);
  },
  beforeRun(job, { parallel, serial, exclusive, firstOfKind, resetSerial }, deps) {
    if (serial && resetSerial && deps.resetWebArenaSite) {
      for (const site of deps.webarenaTaskSites?.(idOf(job)) ?? []) {
        if (READ_ONLY_SITES.has(site)) continue;
        deps.resetWebArenaSite(site);
        deps.out(`RESET_SITE site=${site}`);
      }
    }
    const sites = deps.webarenaTaskSites?.(idOf(job));
    const hasShoppingAdmin = sites ? sites.includes("shopping_admin") : true;
    // Concurrent runs cannot share the admin grid reset; serial, exclusive, and parallel=1 runs can.
    if (hasShoppingAdmin && !firstOfKind && (parallel === 1 || serial || exclusive)) resetBookmarks(deps);
  },
  afterAll(jobs, rows, out, deps) {
    const lines = [
      deps.webarena(["eval", "--output-dir", out, "--task-ids", jobs.map(idOf).join(",")]),
      deps.webarena(["report", "--output-dir", out]),
    ];
    if (process.env.WIZ_BROWSER_SCREENSHOTS === "1") lines.push(deps.webarena(["html", "--output-dir", out]));
    const runs = runsOf(jobs, rows);
    const ended = runs.filter((row) => row.end_reason === "run_end").length;
    return [...lines, `RUNS ${ended}/${runs.length} reached run_end`];
  },
  evalSome(jobs, out, deps) {
    deps.webarena(["eval", "--output-dir", out, "--task-ids", jobs.map(idOf).join(",")]);
  },
  verify: (row, out) => {
    const dir = webarenaDir(out, row.task);
    const failed = scoreFailed(dir);
    if (failed === null) return { verdict: "pending" };
    if (!failed) return { verdict: "ok" };
    return { verdict: "ng", detail: `score ${scoreOf(dir)?.score ?? "?"}` };
  },
  resultLine: (row) => `status=${row.status}`,
  serialAlias: (name, selected) => {
    if (!WEBARENA_ID.test(name)) return null;
    const spec = webarenaSpec(Number(name));
    return selected.has(spec) ? spec : null;
  },
};
