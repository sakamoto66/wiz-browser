/** Phase 1 CLI: queue registration, scheduling, and manifest merging for Playbook training. */

import { mkdirSync } from "node:fs";
import { join, relative } from "node:path";
import { resolveEngine } from "../../src/service/runtime.ts";
import { readJobs, serialSpecs } from "../batch/cli-options.ts";
import { cleanCommit } from "../batch/commit.ts";
import { defaults } from "../batch/deps.ts";
import {
  AUTO_PARALLEL_POLL_MS,
  AutoParallelController,
  formatScaleEvent,
  readMemorySnapshot,
} from "../batch/local/auto-parallel.ts";
import { checkOut, type Registration, register } from "../batch/registry.ts";
import { jsonLines } from "../batch/shared.ts";
import { sourceFor, TASK_SOURCES } from "../batch/tasks/index.ts";
import type { AgentAdapter, Deps, Job } from "../batch/types.ts";
import { type ManifestEntry, mergeManifest, type TrainOutcome } from "./distill.ts";
import { readTrainOptions } from "./options.ts";
import { trainOneTask } from "./runner.ts";

const QUEUE_POLL_MS = 2_000;

async function waitTurn(registration: Registration, deps: Deps): Promise<void> {
  if (registration.myTurn()) return;
  deps.out("WAIT: queued behind another batch; this one starts when the batches before it have ended");
  do await deps.sleep(QUEUE_POLL_MS);
  while (!registration.myTurn());
}

function onceLaunched(adapter: AgentAdapter): AgentAdapter {
  let kept: ReturnType<AgentAdapter["launch"]> | null = null;
  return {
    ...adapter,
    launch(deps) {
      kept ??= adapter.launch(deps);
      return kept;
    },
  };
}

export async function trainPlaybooks(argv: string[], deps: Deps = defaults): Promise<void> {
  const options = readTrainOptions(argv, deps);
  const adapter = onceLaunched(options.adapter);
  if (!relative(process.cwd(), options.out).startsWith("..")) {
    try {
      deps.git("check-ignore", "-q", join(options.out, "train-results.jsonl"));
    } catch {
      throw new Error("--out must be outside the repository or ignored by git");
    }
  }
  const commit = cleanCommit(deps, false);
  checkOut(deps.registry(), options.out);
  deps.out(`ACPX ${deps.acpxVersion()}`);
  try {
    const launch = adapter.launch(deps);
    if (launch.pinned) deps.warm(launch.args[1]);
  } catch {
    // Each run records its own launch failure.
  }

  const all = readJobs(options.specs, 1, deps);
  const serial = serialSpecs(options.serial, all);
  mkdirSync(options.out, { recursive: true });
  const resultsFile = join(options.out, "train-results.jsonl");
  const existing = jsonLines(resultsFile);
  const doneTasks = new Set(existing.map((row) => String(row.task)));

  const queued: Job[] = [];
  const exclusiveQueued: Job[] = [];
  const later: Job[] = [];
  for (const job of all) {
    if (doneTasks.has(job.task)) continue;
    if (serial.has(job.spec)) later.push(job);
    else if (sourceFor(job.kind).mustRunExclusively?.(job, deps)) exclusiveQueued.push(job);
    else queued.push(job);
  }

  const pending = [...queued, ...exclusiveQueued, ...later];
  const manifestEntries: Record<string, ManifestEntry> = {};
  const counts = { first_ok: 0, oracle_ok: 0, failed: 0 };
  for (const row of existing) {
    if (row.outcome === "first_ok" || row.outcome === "oracle_ok" || row.outcome === "failed") {
      counts[row.outcome as TrainOutcome] += 1;
    }
  }

  if (pending.length === 0) {
    deps.out(
      `TRAIN first_ok=${counts.first_ok} oracle_ok=${counts.oracle_ok} failed=${counts.failed} out=${options.playbooksOut}`,
    );
    return;
  }

  const browser = resolveEngine({});
  const registration = register(
    deps.registry(),
    {
      out: options.out,
      cwd: process.cwd(),
      agent: options.agent,
      model: options.model,
      browser,
      commit,
      parallel: options.parallel,
    },
    pending.map((job) => ({ task: job.task, n: 1, kind: job.kind, serial: serial.has(job.spec) })),
  );

  let endReason: "finished" | "stopped" = "stopped";
  try {
    await waitTurn(registration, deps);
    registration.starting();
    for (const source of TASK_SOURCES) {
      const jobs = pending.filter((job) => job.kind === source.kind);
      if (jobs.length > 0) source.beforeAll?.(jobs, deps);
    }
    registration.running();

    const firstOfKind = new Set<string>();
    let failure: unknown = null;
    const runSafely = async (job: Job, isSerial: boolean, isExclusive: boolean) => {
      const seq = pending.indexOf(job);
      try {
        await trainOneTask(job, isSerial, isExclusive, {
          options,
          adapter,
          deps,
          commit,
          resultsFile,
          firstOfKind,
          manifestEntries,
          counts,
          onStart: (home) => registration.start(seq, home),
          onFinish: () => registration.finish(seq),
        });
      } catch (caught) {
        failure = caught;
      }
    };

    if (queued.length > 0) {
      const initial = Math.max(1, Math.min(options.parallel, queued.length));
      const max = options.autoParallel ? Math.max(initial, Math.min(options.maxParallel, queued.length)) : initial;
      const controller = new AutoParallelController({ initial, max, startedAt: deps.now() });
      const snapshotFn = deps.memorySnapshot ?? readMemorySnapshot;
      const inFlight = new Set<Promise<void>>();
      while (!failure && (queued.length > 0 || inFlight.size > 0)) {
        if (options.autoParallel && queued.length > 0) {
          const snapshot = snapshotFn();
          const decision = controller.decide(inFlight.size, queued.length, deps.now(), snapshot);
          if (decision) {
            registration.setParallel(decision.to);
            deps.out(formatScaleEvent(decision, inFlight.size, snapshot));
          }
        }
        while (!failure && queued.length > 0 && inFlight.size < controller.target) {
          const next = queued.shift() as Job;
          const p = runSafely(next, false, false);
          inFlight.add(p);
          void p.finally(() => inFlight.delete(p));
        }
        if (inFlight.size === 0) break;
        if (queued.length === 0) {
          await Promise.all(inFlight);
          break;
        }
        if (options.autoParallel) {
          await Promise.race([...inFlight, deps.sleep(AUTO_PARALLEL_POLL_MS)]);
        } else {
          await Promise.race(inFlight);
        }
      }
      await Promise.all(inFlight);
    }
    for (const job of exclusiveQueued) {
      if (failure) break;
      await runSafely(job, false, true);
    }
    for (const job of later) {
      if (failure) break;
      await runSafely(job, true, true);
    }
    if (failure) throw failure;

    if (pending.length > 0 || Object.keys(manifestEntries).length > 0) {
      mergeManifest(options.playbooksOut, {
        commit,
        agent: options.agent,
        model: options.model,
        factsEnabled: options.factsEnabled,
        counts,
        entries: manifestEntries,
      });
    }
    endReason = "finished";
  } finally {
    try {
      registration.end(endReason);
    } catch (error) {
      deps.out(`WARNING: could not leave the queue: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  deps.out(
    `TRAIN first_ok=${counts.first_ok} oracle_ok=${counts.oracle_ok} failed=${counts.failed} out=${options.playbooksOut}`,
  );
}
