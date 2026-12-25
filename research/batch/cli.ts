/** The batch command line: validates the options, resumes a DIR, and works through the runs. */

import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { writeFileAtomic } from "../../src/core/fs.ts";
import { resolveEngine } from "../../src/service/runtime.ts";
import { reapSession } from "../session-reaper.ts";
import { releaseResearchWeb } from "../web.ts";
import { ACPX_VERSION, totalUsage } from "./acpx.ts";
import { AGENT_CHOICES, agentFor, DEFAULT_AGENT } from "./agents/index.ts";
import {
  AUTO_PARALLEL_POLL_MS,
  AutoParallelController,
  formatScaleEvent,
  readMemorySnapshot,
} from "./auto-parallel.ts";
import { ARMS, type ArmName, armLines, armMetrics, armRun, DEFAULT_CDP } from "./browser-arms.ts";
import { defaults } from "./deps.ts";
import { checkOut, MAX_RUNNING, physicalCores, type Registration, register } from "./registry.ts";
import { cleanCommit, leaseWeb, runTask } from "./runner.ts";
import { refreshSessions, saveKey, trySessions } from "./sessions.ts";
import { jsonLines, list } from "./shared.ts";
import { SHARED_BROWSER_NAME } from "./shared-browser.ts";
import { parseJobs, resolveSerial, sourceFor, TASK_SOURCES } from "./tasks/index.ts";
import type { AgentAdapter, ArmRun, Deps, Job, Json, MemoryArm } from "./types.ts";

const USAGE =
  `usage: node research/batch.ts [--tasks A,B,webarena/0] [--webarena 0,11] (give one or both) [--model MODEL] --out DIR ` +
  `[--agent ${AGENT_CHOICES.join("|")}] [--repeat N] [--parallel N | --max-parallel N] [--serial A,B,webarena/0] [--reset-serial] [--full] ` +
  "[--eval-every N] [--max-ng N] [--memory cold|warmup | --memory-from DIR] [--playbooks on|off] [--shared-browser] " +
  `[--arms ${ARMS.join(",")} [--cdp URL]]`;

const split = (text: string | undefined) => (text ?? "").split(",").filter(Boolean);

/** The options, validated: the agent, the model, the counts, and the runs asked for. */
function readOptions(argv: string[], deps: Deps) {
  const { values } = parseArgs({
    args: argv,
    options: {
      tasks: { type: "string" },
      webarena: { type: "string" },
      agent: { type: "string" },
      repeat: { type: "string", default: "1" },
      parallel: { type: "string" },
      "max-parallel": { type: "string" },
      serial: { type: "string" },
      "reset-serial": { type: "boolean", default: false },
      model: { type: "string" },
      out: { type: "string" },
      full: { type: "boolean", default: false },
      "eval-every": { type: "string", default: "10" },
      "max-ng": { type: "string" },
      memory: { type: "string" },
      "memory-from": { type: "string" },
      playbooks: { type: "string" },
      "shared-browser": { type: "boolean", default: false },
      arms: { type: "string" },
      cdp: { type: "string" },
    },
  });
  const { full } = values;
  const adapter = agentFor(values.agent ?? deps.defaultAgent());
  if (!adapter) throw new Error(USAGE);
  const agent = adapter.name;
  // Snapshot when verification starts, so the children use the model the parent has selected right now.
  const model = values.model ?? (adapter.callerModel ? adapter.callerModel(deps) : adapter.defaultModel);
  const repeat = Number(values.repeat);
  const explicitParallel = values.parallel !== undefined;
  if (explicitParallel && values["max-parallel"] !== undefined) {
    throw new Error("--max-parallel cannot be combined with --parallel");
  }
  const asked = explicitParallel ? Number(values.parallel) : MAX_RUNNING;
  const askedMax =
    values["max-parallel"] === undefined ? Math.max(MAX_RUNNING, physicalCores()) : Number(values["max-parallel"]);
  const positive = (n: number) => Number.isInteger(n) && n >= 1;
  const evalEvery = Number(values["eval-every"]);
  const maxNg = values["max-ng"] === undefined ? null : Number(values["max-ng"]);
  const given = [values.tasks, values.webarena].filter(Boolean).length;
  // An agent with a default model needs one; one with none (a caller's own, or no --model at all) omits it.
  const needsModel = adapter.defaultModel !== null;
  const counts = positive(repeat) && positive(asked) && positive(askedMax) && (evalEvery === 0 || positive(evalEvery));
  if (given === 0 || !values.out || !counts || (maxNg !== null && !positive(maxNg)) || (needsModel && !model))
    throw new Error(USAGE);
  const specs = [...split(values.tasks), ...split(values.webarena).map((id) => `webarena/${id}`)];
  if (specs.length === 0) throw new Error(USAGE);
  const memory = readMemory(values.memory, values["memory-from"]);
  const playbooksArg = values.playbooks ?? "off";
  if (playbooksArg !== "on" && playbooksArg !== "off") throw new Error(USAGE);
  const playbooks: "on" | "off" = playbooksArg;
  const sharedBrowser = values["shared-browser"];
  if (sharedBrowser && process.env.WIZ_BROWSER_ENGINE) {
    throw new Error(`--shared-browser cannot be combined with WIZ_BROWSER_ENGINE=${process.env.WIZ_BROWSER_ENGINE}`);
  }
  const arms = readArms(values.arms, values.cdp);
  if (arms) {
    const not = [
      agent !== "claude" && `--agent ${agent}`,
      asked > 1 && explicitParallel && "--parallel",
      values["max-parallel"] !== undefined && "--max-parallel",
      specs.some((spec) => spec.startsWith("webarena/")) && "WebArena tasks",
      memory && "--memory",
      playbooks === "on" && "--playbooks on",
      sharedBrowser && "--shared-browser",
      process.env.WIZ_BROWSER_ENGINE && "WIZ_BROWSER_ENGINE",
    ].filter(Boolean);
    if (not.length > 0) throw new Error(`--arms cannot be combined with ${not.join(", ")}`);
  }
  // Runs that share one memory folder take turns, so that no run's record is lost to another's.
  const oneAtATime = memory?.arm === "warmup" || Boolean(arms);
  const autoParallel = !explicitParallel && !oneAtATime;
  const parallel = oneAtATime ? 1 : autoParallel ? Math.min(asked, askedMax) : asked;
  const maxParallel = autoParallel ? Math.max(parallel, askedMax) : parallel;
  if (memory?.arm === "warmup" && asked > 1) deps.out("NOTE: --memory warmup runs one at a time");
  return {
    adapter,
    agent,
    model,
    full,
    repeat,
    parallel,
    maxParallel,
    autoParallel,
    specs,
    serial: values.serial,
    resetSerial: values["reset-serial"],
    evalEvery,
    maxNg,
    memory,
    playbooks,
    sharedBrowser,
    arms,
    out: values.out,
  };
}

/** The browser tools to compare, and the dedicated Chrome they act on; null without --arms. */
function readArms(text: string | undefined, cdp: string | undefined): { names: ArmName[]; cdp: string } | null {
  if (text === undefined) {
    if (cdp !== undefined) throw new Error("--cdp is only for --arms");
    return null;
  }
  const names = split(text) as ArmName[];
  if (names.length === 0 || new Set(names).size !== names.length || names.some((name) => !ARMS.includes(name))) {
    throw new Error(USAGE);
  }
  return { names, cdp: cdp ?? DEFAULT_CDP };
}

/** The memory arm asked for: cold, warmup, or a copy of a finished warmup batch's folder; undefined for none. */
function readMemory(arm: string | undefined, from: string | undefined): MemoryArm | undefined {
  if (arm !== undefined && arm !== "cold" && arm !== "warmup") throw new Error(USAGE);
  if (arm !== undefined && from !== undefined) throw new Error(USAGE);
  if (from !== undefined) {
    const dir = resolve(from);
    if (!existsSync(dir)) throw new Error(`--memory-from ${from} is not a folder (a warmup batch's OUT/memory)`);
    return { arm: "from", dir };
  }
  return arm === undefined ? undefined : { arm };
}

/** The runs to make, refusing a repeat of a source that holds one run per output folder. */
function readJobs(specs: string[], repeat: number, deps: Deps): Job[] {
  const all = parseJobs(specs, deps);
  // A source that holds one run per output folder cannot be repeated; the batch refuses before writing anything.
  const once = all.find((job) => !sourceFor(job.kind).repeatable);
  if (once && repeat !== 1) {
    throw new Error(
      `--repeat is not for ${sourceFor(once.kind).label} tasks: a task's output folder holds one run. Use another --out.`,
    );
  }
  return all;
}

/** The specs that --serial names. */
function serialSpecs(text: string | undefined, all: Job[]): Set<string> {
  const selected = new Set(all.map((job) => job.spec));
  const serial = new Set<string>();
  const stray: string[] = [];
  for (const name of split(text)) {
    // A bare ID meant a WebArena task before webarena/ID; a source resolves that compatibility alias.
    const spec = resolveSerial(name, selected);
    if (spec) serial.add(spec);
    else stray.push(name);
  }
  if (stray.length > 0) throw new Error(`--serial names a task that is not run: ${stray.join(", ")}`);
  return serial;
}

/** HEAD and the runs already in results.jsonl, which have to be of this commit and agent. */
function checkResults(
  out: string,
  results: string,
  agent: string,
  arm: string,
  playbooksArm: string,
  sharedBrowser: boolean,
  arms: boolean,
  deps: Deps,
) {
  if (!relative(process.cwd(), out).startsWith("..")) {
    try {
      deps.git("check-ignore", "-q", results);
    } catch {
      throw new Error("--out must be outside the repository or ignored by git");
    }
  }
  const commit = cleanCommit(deps, playbooksArm === "on");
  const existing = jsonLines(results);
  const other = existing.find((row) => row.commit !== commit);
  if (other) throw new Error(`${results} has a run of commit ${other.commit}, not HEAD ${commit}. Use a new --out.`);
  const otherAgent = existing.find((row) => (row.agent ?? DEFAULT_AGENT) !== agent);
  if (otherAgent) {
    throw new Error(
      `${results} has a run of agent ${otherAgent.agent ?? DEFAULT_AGENT}, not ${agent}. Use a new --out.`,
    );
  }
  const otherArm = existing.find((row) => (row.memory ?? "none") !== arm);
  if (otherArm) {
    throw new Error(`${results} has a run of memory arm ${otherArm.memory ?? "none"}, not ${arm}. Use a new --out.`);
  }
  // Rows written before --playbooks existed carry no arm; only recorded arms must not mix.
  const otherPlaybooks = existing.find((row) => row.playbooks !== undefined && row.playbooks !== playbooksArm);
  if (otherPlaybooks) {
    throw new Error(
      `${results} has a run of playbooks arm ${otherPlaybooks.playbooks}, not ${playbooksArm}. Use a new --out.`,
    );
  }
  const otherShared = existing.find((row) => Boolean(row.shared_browser) !== sharedBrowser);
  if (otherShared) {
    throw new Error(
      `${results} has a run of shared_browser=${Boolean(otherShared.shared_browser)}, not ${sharedBrowser}. Use a new --out.`,
    );
  }
  if (existing.some((row) => (row.arm !== undefined) !== arms)) {
    throw new Error(`${results} has runs ${arms ? "without" : "with"} --arms. Use a new --out.`);
  }
  return { commit, existing };
}

type Queued = { job: Job; key: Json };

/** Splits the runs into done, parallel-safe, exclusive non-serial, and --serial runs. */
function planRuns(
  all: Job[],
  repeat: number,
  serial: Set<string>,
  existing: Json[],
  fixed: Json,
  arms: ArmName[] | null,
  deps: Deps,
) {
  const rows: Json[] = [];
  const queued: Queued[] = [];
  const exclusiveQueued: Queued[] = [];
  const later: Queued[] = [];
  for (let n = 1; n <= repeat; n++) {
    // The arms of a task run one after the other, and swap who goes first at each repeat.
    const order: (ArmName | null)[] = arms ? (n % 2 ? arms : [...arms].reverse()) : [null];
    for (const [job, arm] of all.flatMap((job) => order.map((arm) => [job, arm] as const))) {
      const key = {
        agent: fixed.agent,
        task: job.task,
        n,
        profile: fixed.profile,
        model: fixed.model,
        ...(arm ? { arm } : {}),
      };
      const row = existing.find((one) =>
        Object.entries(key).every(([k, v]) => (k === "agent" ? (one.agent ?? DEFAULT_AGENT) : one[k]) === v),
      );
      if (row) rows.push(row);
      else if (serial.has(job.spec)) later.push({ job, key });
      else if (sourceFor(job.kind).mustRunExclusively?.(job, deps)) exclusiveQueued.push({ job, key });
      else queued.push({ job, key });
    }
  }
  return { rows, queued, exclusiveQueued, later };
}

interface Batch {
  adapter: AgentAdapter;
  model: string | null;
  full: boolean;
  parallel: number;
  maxParallel: number;
  autoParallel: boolean;
  resetSerial: boolean;
  out: string;
  results: string;
  commit: string;
  profile: string;
  rows: Json[];
  deps: Deps;
  /** Score the finished runs every this many runs (--eval-every); 0 scores them only at the end. */
  evalEvery: number;
  /** How the runs treat site memory; absent when each starts empty. */
  memory: MemoryArm | undefined;
  /** Whether the checkout's approved playbooks reach the runs; off unless --playbooks on. */
  playbooks: "on" | "off";
  /** Whether runs share one headless Chrome over CDP (`--shared-browser`). */
  sharedBrowser: boolean;
  /** CDP endpoint URL of the active shared Chrome while the batch owns the turn. */
  sharedBrowserUrl: string | null;
  /** The browser tools being compared (--arms); null for a normal batch. */
  arms: { names: ArmName[]; cdp: string } | null;
  /** Start no more runs once this many runs of this batch are NG (--max-ng); null never stops. */
  maxNg: number | null;
  /** The runs this batch has made, and those of them not yet handed to evalEvery. */
  made: { job: Job; row: Json }[];
  pendingEval: Job[];
  /** Set when --max-ng is reached: why no more runs start. */
  stop: string | null;
}

/** The adapter whose `launch` is read once for the batch: its host's version is asked for once, not for every run. */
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
async function runQueued(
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
    if (cleanCommit(deps, batch.playbooks === "on") !== commit)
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
  const options = { model, full, out, playbooks: batch.playbooks, ...(batch.memory ? { memory: batch.memory } : {}) };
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
    ...(batch.memory ? { memory: batch.memory.arm } : {}),
    playbooks: batch.playbooks,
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

/** Scores the runs made since the last time, so a weak batch shows early; a failed eval does not stop the batch. */
function evalNow(batch: Batch): void {
  const { out, deps } = batch;
  const jobs = batch.pendingEval.splice(0);
  for (const source of TASK_SOURCES) {
    const some = jobs.filter((job) => job.kind === source.kind);
    if (some.length === 0 || !source.evalSome) continue;
    try {
      source.evalSome(some, out, deps);
    } catch (error) {
      deps.out(
        `WARNING: could not score ${source.label} runs: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const { ok, ng, pending } = tally(batch);
  deps.out(`EVAL ${batch.made.length} run(s): ok=${ok} ng=${ng} pending=${pending}`);
}

/** OK, NG and not-yet-verified runs among those this batch has made, by each source's verify(). */
function tally(batch: Batch) {
  const results = batch.made.map(({ job, row }) => sourceFor(job.kind).verify?.(row, batch.out)?.verdict ?? "pending");
  return {
    ok: results.filter((one) => one === "ok").length,
    ng: results.filter((one) => one === "ng").length,
    pending: results.filter((one) => one === "pending").length,
  };
}

/** Stops starting runs once --max-ng runs of this batch are NG; runs under way finish. */
function checkNg(batch: Batch): void {
  if (batch.maxNg === null || batch.stop) return;
  const { ng } = tally(batch);
  if (ng < batch.maxNg) return;
  batch.stop = `${ng} NG run(s) reached --max-ng ${batch.maxNg}`;
  batch.deps.out(`STOP: ${batch.stop}; no more runs start`);
}

/**
 * Cleans up the sessions a run left without finish (a timeout, a second session): stops their browsers and releases
 * their research web leases, so the server can stop. Call it after the run has ended. A released lease is taken
 * out of its session, so a later finish of that session does not release it again and stop a server other runs use.
 */
async function cleanLeftSessions(home: string, deps: Deps): Promise<void> {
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
async function runPending(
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
    deps.out("NOTE: running shopping_admin tasks sequentially to prevent Magento ui_bookmark cross-contamination");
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

/** Reads every counted run's home again: a host can start a session after its line was written. */
function recordLateSessions(batch: Batch, all: Job[]): void {
  const counted = new Set(all.filter((job) => sourceFor(job.kind).sessions).map((job) => job.task));
  const rows = batch.rows.filter((row) => counted.has(row.task));
  refreshSessions(batch.out, rows, batch.deps.out);
  saveKey(batch.results, rows, "sessions");
}

/** Each source's own summary, the one verify() tally over every run of the batch, then the tokens. */
function report(batch: Batch, all: Job[]): void {
  const { rows, out, deps } = batch;
  for (const line of batch.arms ? armLines(rows) : []) deps.out(line);
  for (const source of TASK_SOURCES) {
    const jobs = all.filter((job) => job.kind === source.kind);
    // A source's summary reads wiz-browser's sessions, which an arm of another tool has none of.
    if (jobs.length === 0 || batch.arms) continue;
    for (const line of source.afterAll?.(jobs, rows, out, deps) ?? []) deps.out(line);
  }
  const kindOfTask = new Map(all.map((job) => [job.task, job.kind]));
  const verdicts = rows
    .filter((row) => kindOfTask.has(row.task))
    .map((row) => sourceFor(kindOfTask.get(row.task) as string).verify?.(row, out)?.verdict ?? "pending");
  const count = (verdict: string) => verdicts.filter((one) => one === verdict).length;
  deps.out(`VERIFY ok=${count("ok")} ng=${count("ng")} pending=${count("pending")} (${verdicts.length} run(s))`);
  const total = totalUsage(rows);
  deps.out(
    `USAGE ${
      Object.entries(total)
        .map(([key, value]) => `${key}=${value}`)
        .join(" ") || "none reported"
    }`,
  );
  const missing = rows.filter((row) => !row.usage).length;
  if (missing > 0) deps.out(`USAGE missing for ${missing} run(s)`);
  const needInput = rows.filter((row) => row.end_reason === "needs_input").length;
  if (needInput > 0)
    deps.out(`NEEDS_INPUT ${needInput} run(s): the host asked a question and stopped; not counted as a success`);
}

export async function batch(argv: string[], deps: Deps = defaults): Promise<void> {
  const read = readOptions(argv, deps);
  const options = { ...read, adapter: onceLaunched(read.adapter) };
  const {
    adapter,
    agent,
    model,
    full,
    repeat,
    parallel,
    maxParallel,
    autoParallel,
    resetSerial,
    evalEvery,
    maxNg,
    memory,
    playbooks,
    sharedBrowser,
    arms,
  } = options;
  const all = readJobs(options.specs, repeat, deps);
  const serial = serialSpecs(options.serial, all);
  const out = resolve(options.out);
  const results = join(out, "results.jsonl");
  const { commit, existing } = checkResults(
    out,
    results,
    agent,
    memory?.arm ?? "none",
    playbooks,
    sharedBrowser,
    Boolean(arms),
    deps,
  );
  // Stops here, with nothing recorded, when the pinned acpx cannot run; also fetches it before the parallel runs do.
  deps.out(`ACPX ${deps.acpxVersion()}`);
  try {
    const launch = adapter.launch(deps);
    if (launch.pinned) deps.warm(launch.args[1]);
  } catch {
    // Each run records its own launch failure.
  }
  checkOut(deps.registry(), out); // Also for a batch with nothing to run, which rewrites results.jsonl all the same.
  mkdirSync(out, { recursive: true });
  const profile = adapter.profile(full);
  // A host that cannot be given deny rules reads what the guard keeps from a run: the expected answers.
  const guarded = all.filter((job) => sourceFor(job.kind).guard);
  if (guarded.length > 0 && !("guard" in adapter.isolation(true, full).applied)) {
    deps.out(
      `WARNING: ${agent} cannot enforce the guard: ${guarded.length} run(s) of tasks with expected answers can read them`,
    );
  }
  const { rows, queued, exclusiveQueued, later } = planRuns(
    all,
    repeat,
    serial,
    existing,
    { agent, profile, model },
    arms?.names ?? null,
    deps,
  );
  const state: Batch = {
    adapter,
    model,
    full,
    parallel,
    maxParallel,
    autoParallel,
    resetSerial,
    out,
    results,
    commit,
    profile,
    rows,
    deps,
    evalEvery,
    maxNg,
    memory,
    playbooks,
    sharedBrowser,
    sharedBrowserUrl: null,
    arms,
    made: [],
    pendingEval: [],
    stop: null,
  };
  await runPending(state, all, queued, exclusiveQueued, later);
  recordLateSessions(state, all);
  report(state, all);
  if (state.stop) {
    deps.out(
      `STOPPED: ${state.stop}; ${state.made.length} run(s) made, the rest not started (the same --out runs them)`,
    );
  }
}
