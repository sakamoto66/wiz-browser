/** Takes the batch's place in the machine's queue, then runs its runs when its turn comes. */

import { resolveEngine } from "../../../src/service/runtime.ts";
import { type Registration, register } from "../registry.ts";
import type { Batch, Queued } from "../state.ts";
import { TASK_SOURCES } from "../tasks/index.ts";
import type { Deps, Job } from "../types.ts";
import {
  AUTO_PARALLEL_POLL_MS,
  AutoParallelController,
  formatScaleEvent,
  readMemorySnapshot,
} from "./auto-parallel.ts";
import { cleanLeftSessions, runQueued } from "./run-one.ts";
import { SHARED_BROWSER_NAME } from "./shared-browser.ts";

const QUEUE_POLL_MS = 2_000;

/** Waits until every batch that started before this one has ended. */
async function waitTurn(registration: Registration, deps: Deps): Promise<void> {
  if (registration.myTurn()) return;
  deps.out("WAIT: queued behind another batch; this one starts when the batches before it have ended");
  do await deps.sleep(QUEUE_POLL_MS);
  while (!registration.myTurn());
}

/**
 * Takes this batch's place in the machine's queue and, when its turn comes, runs its runs; gives the turn up when they
 * are done or the batch stops.
 */
export async function runPending(
  batch: Batch,
  all: Job[],
  queued: Queued[],
  exclusiveQueued: Queued[],
  later: Queued[],
): Promise<void> {
  const { adapter, parallel, out, deps } = batch;
  const pending = [...queued, ...exclusiveQueued, ...later];
  if (pending.length === 0) return;
  // The browser a normal run resolves to (WIZ_BROWSER_ENGINE, then the browsers.json default, then auto), recorded
  // like the tool and model so the dashboard can show it from registration on. A temporary headed Chrome login
  // does not change it, and neither does a browser a host asks for in one call.
  const named = batch.sharedBrowser ? SHARED_BROWSER_NAME : batch.arms ? "dedicated-chrome" : null;
  const browser = named ?? resolveEngine({});
  const registration = register(
    deps.registry(),
    { out, cwd: process.cwd(), agent: adapter.name, model: batch.model, browser, commit: batch.commit, parallel },
    pending.map((one) => ({ task: one.job.task, n: one.key.n, kind: one.job.kind, serial: later.includes(one) })),
  );
  let reason: "finished" | "stopped" = "stopped";
  try {
    await waitTurn(registration, deps);
    registration.starting();
    await runTurn(batch, all, queued, exclusiveQueued, later, registration);
    if (!batch.stop) reason = "finished";
  } finally {
    try {
      registration.end(reason);
    } catch (error) {
      // Not instead of what stopped the batch; the next batch to look takes the turn back.
      deps.out(`WARNING: could not leave the queue: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Runs the queued runs, `parallel` at a time, then exclusive non-serial runs, then --serial runs. */
async function runTurn(
  batch: Batch,
  all: Job[],
  queued: Queued[],
  exclusiveQueued: Queued[],
  later: Queued[],
  registration: Registration,
): Promise<void> {
  const { parallel, deps } = batch;
  const pending = [...queued, ...exclusiveQueued, ...later];
  for (const source of TASK_SOURCES) {
    const jobs = all.filter((job) => job.kind === source.kind);
    if (jobs.length > 0) source.beforeAll?.(jobs, deps);
  }
  if (parallel > 1 && exclusiveQueued.length > 0) {
    for (const source of TASK_SOURCES) {
      const jobs = exclusiveQueued.filter((one) => one.job.kind === source.kind).map((one) => one.job);
      if (jobs.length === 0) continue;
      for (const note of source.exclusiveNotes?.(jobs, deps) ?? []) deps.out(note);
    }
  }
  registration.running();
  let shared: { url: string; pid?: number; engine?: string; stop(): Promise<void> } | null = null;
  if (batch.sharedBrowser) {
    if (!deps.startSharedBrowser) throw new Error("--shared-browser is not supported in this environment");
    shared = await deps.startSharedBrowser();
    batch.sharedBrowserUrl = shared.url;
    deps.out(
      `SHARED_BROWSER ${SHARED_BROWSER_NAME} ${shared.url}${shared.engine ? ` engine=${shared.engine}` : ""}${shared.pid ? ` pid=${shared.pid}` : ""}`,
    );
  }
  const firstOfKind = new Set<string>();
  let failure: unknown = null;
  const runOne = async (next: Queued, serial: boolean, exclusive: boolean) => {
    const seq = pending.indexOf(next);
    try {
      const started = (home: string) => registration.start(seq, home);
      const home = await runQueued(batch, next, serial, exclusive, firstOfKind, started);
      await cleanLeftSessions(home, deps);
      // After the run's browsers are gone.
      registration.finish(seq);
      deps.out(deps.progress());
    } catch (caught) {
      failure = caught;
    }
  };
  /** Takes the next run until the queue is empty, or until any slot has stopped the batch. */
  const work = async (queue: Queued[], exclusive: boolean) => {
    while (!failure && !batch.stop && queue.length > 0) {
      await runOne(queue.shift() as Queued, queue === later, exclusive);
    }
  };
  const workQueued = async () => {
    if (queued.length === 0) return;
    const initial = Math.max(1, Math.min(parallel, queued.length));
    const max = batch.autoParallel ? Math.max(initial, Math.min(batch.maxParallel, queued.length)) : initial;
    const controller = new AutoParallelController({ initial, max, startedAt: deps.now() });
    const snapshotFn = deps.memorySnapshot ?? readMemorySnapshot;
    if (batch.autoParallel && max > initial) {
      deps.out(`AUTO_PARALLEL start=${initial} max=${max}`);
    }
    const inFlight = new Set<Promise<void>>();
    const launch = () => {
      const p = runOne(queued.shift() as Queued, false, false);
      inFlight.add(p);
      void p.finally(() => inFlight.delete(p));
    };
    while (!failure && !batch.stop && (queued.length > 0 || inFlight.size > 0)) {
      if (batch.autoParallel && queued.length > 0) {
        const snapshot = snapshotFn();
        const decision = controller.decide(inFlight.size, queued.length, deps.now(), snapshot);
        if (decision) {
          registration.setParallel(decision.to);
          deps.out(formatScaleEvent(decision, inFlight.size, snapshot));
        }
      }
      while (!failure && !batch.stop && queued.length > 0 && inFlight.size < controller.target) {
        launch();
      }
      if (inFlight.size === 0) break;
      if (queued.length === 0) {
        await Promise.all(inFlight);
        break;
      }
      if (batch.autoParallel) {
        await Promise.race([...inFlight, deps.sleep(AUTO_PARALLEL_POLL_MS)]);
      } else {
        await Promise.race(inFlight);
      }
    }
    await Promise.all(inFlight);
  };
  try {
    await workQueued();
    await work(exclusiveQueued, true);
    await work(later, true);
  } finally {
    batch.sharedBrowserUrl = null;
    await shared?.stop();
  }
  if (failure) throw failure;
}
