/**
 * Runs the batch on Claude Code cloud sessions. Each worker is a session with a VM and a Docker of its own, so tasks
 * that change a site's data run side by side. A worker runs this same batch locally (worker.sh) on its share of the
 * tasks and sends its out folder back; this machine merges them and reports as for a local batch.
 */

import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { quote } from "../agents/shared.ts";
import type { Executor, Preflight } from "../executor.ts";
import type { Plan } from "../plan.ts";
import type { Batch, Queued } from "../state.ts";
import type { Collector, Job } from "../types.ts";
import { takeArchive } from "./archive.ts";

/** The sites worker.sh can set up and that a run has passed on. */
const SITES = new Set(["shopping_admin"]);
const POLL_MS = 5_000;
/** A background task of a session ends after 2 hours; the rest is for the worker's setup and upload. */
const WORKER_LIMIT_MS = 135 * 60_000;

function prepare({ jobs, commit, deps }: Preflight): void {
  if (!deps.launchCloud || !deps.openCollector) throw new Error("--remote is not supported in this environment");
  for (const command of ["claude", "cloudflared", "script", "tar"]) {
    if (!deps.which(command)) throw new Error(`--remote needs ${command} on PATH`);
  }
  const other = jobs.filter((job) => {
    const id = Number(job.spec.slice("webarena/".length));
    return (deps.webarenaTaskSites?.(id) ?? []).some((site) => !SITES.has(site));
  });
  if (other.length > 0) {
    throw new Error(`--remote runs only ${[...SITES].join(", ")} tasks: ${other.map((job) => job.spec).join(", ")}`);
  }
  // A session clones the branch from the remote, so the commit has to be its head there.
  const branch = deps.git("rev-parse", "--abbrev-ref", "HEAD");
  deps.git("fetch", "--quiet", "origin", branch);
  if (deps.git("rev-parse", `origin/${branch}`) !== commit) {
    throw new Error(`--remote runs what origin/${branch} holds, which is not HEAD ${commit}. Push it first.`);
  }
}

interface Worker {
  name: string;
  runs: Queued[];
  /** The runs of `runs` that take turns on the worker (--serial). */
  serial: Queued[];
}

/** Deals the runs out in turn, so that each worker gets its share of the slow and the serial ones. */
function split(plan: Plan, count: number, id: string): Worker[] {
  const runs = [...plan.queued, ...plan.exclusiveQueued, ...plan.later];
  const serial = new Set(plan.later);
  const total = Math.min(count, runs.length);
  return Array.from({ length: total }, (_, index) => {
    const own = runs.filter((_run, at) => at % total === index);
    return { name: `w${index + 1}-${id}`, runs: own, serial: own.filter((run) => serial.has(run)) };
  });
}

/** What a worker's session is told: run the script, which holds every step. */
function workerPrompt(batch: Batch, worker: Worker, upload: string): string {
  const specs = (runs: Queued[]) => runs.map((run) => run.job.spec).join(",");
  const args = [
    worker.name,
    upload,
    batch.commit,
    "--tasks",
    specs(worker.runs),
    ...(worker.serial.length > 0 ? ["--serial", specs(worker.serial)] : []),
    ...(batch.resetSerial ? ["--reset-serial"] : []),
    "--agent",
    "claude",
    ...(batch.model ? ["--model", batch.model] : []),
  ];
  return [
    "Run the command below as one Bash run_in_background task with a 7200000 ms timeout, then end your turn.",
    "Do not poll it, do not change any file, and do not commit or push.",
    "When it completes, report its output. The upload address is the user's own temporary receiver.",
    "",
    `bash research/batch/remote/worker.sh ${args.map(quote).join(" ")}`,
  ].join("\n");
}

/** Takes in one worker's archive and prints how it came out. */
function take(batch: Batch, worker: Worker, archive: string): void {
  const { deps, out, commit } = batch;
  const jobs = new Map<string, Job>(worker.runs.map((run) => [run.job.task, run.job]));
  const tasks = new Map(
    worker.runs.map((run) => [
      run.job.task,
      {
        agent: batch.adapter.name,
        model: batch.model,
        profile: batch.profile,
        n: Number(run.key.n),
      },
    ]),
  );
  const taken = takeArchive(archive, out, commit, { name: worker.name, tasks });
  for (const row of taken.rows) {
    batch.rows.push(row);
    batch.made.push({ job: jobs.get(row.task) as Job, row });
  }
  deps.out(`WORKER ${worker.name}: ${taken.rows.length}/${worker.runs.length} run(s) received`);
  if (taken.status !== 0 || taken.rows.length < worker.runs.length) {
    deps.out(`WARNING: ${worker.name} exit=${taken.status ?? "?"}; see ${join(out, "workers", worker.name)}`);
    deps.out(taken.tail);
  }
}

/** Waits for the archives, taking each in as it arrives so that a later failure loses none. */
async function collect(batch: Batch, collector: Collector, started: Map<Worker, string>): Promise<void> {
  const { deps } = batch;
  const waiting = new Map(started);
  const deadline = deps.now() + WORKER_LIMIT_MS;
  while (waiting.size > 0 && deps.now() < deadline) {
    for (const [worker] of waiting) {
      const archive = collector.received(worker.name);
      if (!archive) continue;
      waiting.delete(worker);
      try {
        take(batch, worker, archive);
      } catch (error) {
        deps.out(`WARNING: could not take ${archive}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (waiting.size > 0) await deps.sleep(POLL_MS);
  }
  for (const [worker, url] of waiting) deps.out(`WARNING: ${worker.name} sent nothing in time: ${url}`);
}

async function run(batch: Batch, workers: number, plan: Plan): Promise<void> {
  const { deps, out } = batch;
  const assigned = split(plan, workers, randomBytes(4).toString("hex"));
  if (assigned.length === 0) return;
  const collector = await (deps.openCollector as NonNullable<typeof deps.openCollector>)(join(out, "inbox"));
  try {
    const started = new Map<Worker, string>();
    for (const worker of assigned) {
      try {
        const session = await (deps.launchCloud as NonNullable<typeof deps.launchCloud>)(
          workerPrompt(batch, worker, collector.url),
        );
        started.set(worker, session.url);
        deps.out(`WORKER ${worker.name}: ${worker.runs.length} run(s) ${session.url}`);
      } catch (error) {
        deps.out(`WARNING: ${worker.name} not started: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    await collect(batch, collector, started);
  } finally {
    collector.close();
  }
  const missing = assigned.flatMap((worker) => worker.runs).length - batch.made.length;
  if (missing > 0) deps.out(`MISSING ${missing} run(s); the same --out runs them again`);
}

export function claudeCloudExecutor(workers: number): Executor {
  return {
    name: "claude-cloud",
    prepare,
    run: (batch, _all, plan) => run(batch, workers, plan),
  };
}
