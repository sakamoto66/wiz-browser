/** The batch command line's option reading: the usage line, the options, the arms, the memory, the jobs and --serial. */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { AGENT_CHOICES, agentFor } from "./agents/index.ts";
import { ARMS, type ArmName, DEFAULT_CDP } from "./browser-arms.ts";
import { MAX_RUNNING, physicalCores } from "./registry.ts";
import { parseJobs, resolveSerial, sourceFor } from "./tasks/index.ts";
import type { Deps, Job, MemoryArm } from "./types.ts";

const USAGE =
  `usage: node research/batch.ts [--tasks A,B,webarena/0] [--webarena 0,11] (give one or both) [--model MODEL] --out DIR ` +
  `[--agent ${AGENT_CHOICES.join("|")}] [--repeat N] [--parallel N | --max-parallel N] [--serial A,B,webarena/0] [--reset-serial] [--full] ` +
  "[--eval-every N] [--max-ng N] [--memory cold|warmup | --memory-from DIR] [--playbooks on|off] [--shared-browser] " +
  `[--arms ${ARMS.join(",")} [--cdp URL]] [--remote claude-cloud [--workers N]]`;

const split = (text: string | undefined) => (text ?? "").split(",").filter(Boolean);

/** The options, validated: the agent, the model, the counts, and the runs asked for. */
export function readOptions(argv: string[], deps: Deps) {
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
      "eval-every": { type: "string" },
      "max-ng": { type: "string" },
      memory: { type: "string" },
      "memory-from": { type: "string" },
      playbooks: { type: "string" },
      "shared-browser": { type: "boolean", default: false },
      arms: { type: "string" },
      cdp: { type: "string" },
      remote: { type: "string" },
      workers: { type: "string" },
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
  const explicitEvalEvery = values["eval-every"] !== undefined;
  const evalEvery = explicitEvalEvery ? Number(values["eval-every"]) : 10;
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
  const remote = readRemote(values.remote, values.workers);
  if (remote) {
    const not = [
      agent !== "claude" && `--agent ${agent}`,
      explicitParallel && "--parallel (use --workers)",
      values["max-parallel"] !== undefined && "--max-parallel (use --workers)",
      specs.some((spec) => !spec.startsWith("webarena/")) && "tasks/ tasks",
      memory && "--memory",
      playbooks === "on" && "--playbooks on",
      sharedBrowser && "--shared-browser",
      arms && "--arms",
      explicitEvalEvery && "--eval-every",
      maxNg !== null && "--max-ng",
      full && "--full",
    ].filter(Boolean);
    if (not.length > 0) throw new Error(`--remote cannot be combined with ${not.join(", ")}`);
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
    remote,
    out: values.out,
  };
}

const DEFAULT_WORKERS = 4;

/** Where else to make the runs, and on how many machines at once; null runs them here. */
function readRemote(name: string | undefined, workers: string | undefined): { workers: number } | null {
  if (name === undefined) {
    if (workers !== undefined) throw new Error("--workers is only for --remote");
    return null;
  }
  const count = workers === undefined ? DEFAULT_WORKERS : Number(workers);
  if (name !== "claude-cloud" || !Number.isInteger(count) || count < 1) throw new Error(USAGE);
  return { workers: count };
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
export function readJobs(specs: string[], repeat: number, deps: Deps): Job[] {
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
export function serialSpecs(text: string | undefined, all: Job[]): Set<string> {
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
