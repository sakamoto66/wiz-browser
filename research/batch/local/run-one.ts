/** Runs one queued run and records its line in results.jsonl, then cleans up the sessions it left behind. */

import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../../../src/core/fs.ts";
import { reapSession } from "../../session-reaper.ts";
import { releaseResearchWeb } from "../../web.ts";
import { ACPX_VERSION } from "../acpx.ts";
import { type ArmName, armMetrics, armRun } from "../browser-arms.ts";
import { cleanCommit } from "../commit.ts";
import { playbooksLabel, playbooksTracked } from "../playbooks.ts";
import { trySessions } from "../sessions.ts";
import { list } from "../shared.ts";
import type { Batch, Queued } from "../state.ts";
import { sourceFor } from "../tasks/index.ts";
import type { AgentAdapter, ArmRun, Deps, Job, Json } from "../types.ts";
import { leaseWeb, runTask } from "./runner.ts";
import { checkNg, evalNow } from "./score.ts";

/** What a row says about how its host was started, which is the same for every run of the batch. */
function describeLaunch(adapter: AgentAdapter, deps: Deps, guarded = false, full = false): Json {
  let launch: ReturnType<AgentAdapter["launch"]> | null = null;
  try {
    launch = adapter.launch(deps);
  } catch {
    // The run records its own launch failure.
  }
  return {
    acpx_version: ACPX_VERSION,
    adapter: launch?.adapter ?? null,
    adapter_pinned: launch?.pinned ?? null,
    agent_launch: launch?.args.join(" ") ?? null,
    agent_version: launch?.host ?? null,
    agent_confirmed: adapter.confirmed,
    batch_node_version: process.version,
    isolation: adapter.isolation(guarded, full),
  };
}

/** One queued run: records its line in results.jsonl. */
export async function runQueued(
  batch: Batch,
  { job, key }: Queued,
  serial: boolean,
  exclusive: boolean,
  firstOfKind: Set<string>,
  started: (home: string) => void,
): Promise<string> {
  const { adapter, model, full, parallel, resetSerial, out, results, commit, profile, rows, deps } = batch;
  const source = sourceFor(job.kind);
  const first = !firstOfKind.has(job.kind);
  firstOfKind.add(job.kind);
  source.beforeRun?.(job, { parallel, serial, exclusive, firstOfKind: first, resetSerial }, deps);
  // A new home for every run, so a log left by an interrupted run is never taken for this one.
  const home = join(
    out,
    "homes",
    `${key.arm ? `${job.task}-${key.arm}` : job.task}-${key.n}-${randomUUID().slice(0, 8)}`,
  );
  await source.load?.(job, deps);
  const web = await leaseWeb(job, source, deps);
  const name = key.arm ? `${job.task}-${key.arm}` : job.task;
  const base = web?.base ?? process.env.WIZ_BROWSER_RESEARCH_BASE_URL;
  let arm: ArmRun | null = null;
  try {
    if (cleanCommit(deps, playbooksTracked(batch.playbooks)) !== commit)
      throw new Error(`HEAD moved from ${commit} during the batch. Stopped.`);
    if (batch.arms) {
      if (!base) throw new Error("--arms needs the research web server");
      arm = await armRun(key.arm, job, base);
      await prepareArmBrowser(batch.arms.cdp, key.arm, arm.origin, deps);
    }
  } catch (error) {
    await web?.release();
    throw error;
  }
  deps.out(`RUN ${job.task} #${key.n} (${profile})`);
  started(home);
  const options = { model, full, out, playbooks: batch.playbooks };
  const guarded = Boolean(source.guard?.(job, source.env(job, options), out));
  const launch = describeLaunch(adapter, deps, guarded, full);
  const run = await runTask(
    job,
    source,
    home,
    join(out, "acpx", `${name}-${key.n}.ndjson`),
    options,
    adapter,
    deps,
    web,
    // Every arm acts on the dedicated Chrome: for wiz it is written as the run's browser.
    batch.arms?.cdp ?? batch.sharedBrowserUrl,
    arm,
  );
  const judged = batch.arms
    ? await judgeArm(batch.arms.cdp, key.arm, job, (arm as ArmRun).origin, run, home, deps)
    : null;
  const read = source.sessions;
  const sessions = read ? trySessions(() => read(job, home), home, deps.out) : null;
  // The line is written even when the sessions cannot be read; without them the run is counted as unchecked.
  const row = {
    ...key,
    commit,
    ...launch,
    serial,
    playbooks: playbooksLabel(batch.playbooks),
    ...(batch.playbooksHash !== undefined ? { playbooks_hash: batch.playbooksHash } : {}),
    shared_browser: batch.sharedBrowser,
    ...run,
    ...judged,
    home,
    ...(sessions ? { sessions } : {}),
  };
  appendFileSync(results, `${JSON.stringify(row)}\n`);
  deps.out(`  ${name} #${key.n} ${source.resultLine(row)} end_reason=${row.end_reason} exit=${row.exit_code}`);
  if (row.end_reason === "wrapper_bypassed") {
    const logs = Array.isArray(row.untracked_logs) ? row.untracked_logs.join(", ") : "";
    deps.out(`WARNING: ${job.task} #${key.n} bypassed the research wrapper (wrote untracked log: ${logs})`);
  }
  rows.push(row);
  batch.made.push({ job, row });
  batch.pendingEval.push(job);
  if (batch.evalEvery > 0 && batch.pendingEval.length >= batch.evalEvery) evalNow(batch);
  checkNg(batch);
  return home;
}

/** Stops before a run that could act on another Chrome than the dedicated one, and clears the task's old tabs. */
async function prepareArmBrowser(cdp: string, arm: ArmName, origin: string, deps: Deps): Promise<void> {
  const browser = deps.armBrowser;
  if (!browser) throw new Error("--arms is not supported in this environment");
  if (!(await browser.up(cdp))) throw new Error(`No Chrome answers at ${cdp}. Start the dedicated Chrome first.`);
  if (arm === "chrome") {
    const others = browser.otherChromes(cdp);
    if (others === null)
      deps.out("WARNING: could not check that no other Chrome is connected to the Claude in Chrome extension");
    else if (others > 0) {
      throw new Error("Another Chrome is running; Claude in Chrome could act on it. Quit it, background apps too.");
    }
  }
  await browser.closeTabs(cdp, origin);
}

/**
 * The metrics of an arm's run. wiz closes its tab and is judged by its run_end; chrome leaves it open and is judged
 * here, by the same verify().
 */
async function judgeArm(
  cdp: string,
  arm: ArmName,
  job: Job,
  origin: string,
  run: Json,
  home: string,
  deps: Deps,
): Promise<Json> {
  const metrics = armMetrics(home, run.acpx_log);
  if (arm !== "chrome") return metrics;
  try {
    const found = await (deps.armBrowser as NonNullable<Deps["armBrowser"]>).verify(cdp, origin, job.task);
    return {
      ...metrics,
      verified: found.verified,
      tabs: found.tabs,
      evidence: found.evidence,
      // There is no run_end to stop at: a host that exited normally has ended.
      end_reason: run.end_reason === "no_run_end" ? "host_exit" : run.end_reason,
    };
  } catch (error) {
    return { ...metrics, verify_error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Cleans up the sessions a run left without finish (a timeout, a second session): stops their browsers and releases
 * their research web leases, so the server can stop. Call it after the run has ended. A released lease is taken
 * out of its session, so a later finish of that session does not release it again and stop a server other runs use.
 */
export async function cleanLeftSessions(home: string, deps: Deps): Promise<void> {
  const state = join(home, "state");
  for (const name of list(state)) {
    if (!/^session(-[A-Za-z0-9_-]+)?\.json$/.test(name)) continue;
    const file = join(state, name);
    const warn = (what: string, error: unknown) =>
      deps.out(`WARNING: could not ${what} of ${file}: ${error instanceof Error ? error.message : String(error)}`);
    try {
      await reapSession(JSON.parse(readFileSync(file, "utf8")));
    } catch (error) {
      warn("stop the browser", error);
    }
    try {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      const pid = saved.meta?.research_web?.pid;
      if (!Number.isInteger(pid)) continue;
      await releaseResearchWeb(process.cwd(), pid);
      delete saved.meta.research_web;
      writeFileAtomic(file, JSON.stringify(saved), { mode: 0o600 });
    } catch (error) {
      warn("release the research web server", error);
    }
  }
}
