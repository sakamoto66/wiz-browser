/** CLI option parsing for `research/train-playbooks.ts`. */

import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { AGENT_CHOICES, agentFor } from "../batch/agents/index.ts";
import { DEFAULT_PLAYBOOKS_DIR } from "../batch/playbooks.ts";
import { MAX_RUNNING, physicalCores } from "../batch/registry.ts";
import type { Deps } from "../batch/types.ts";

const USAGE =
  `usage: node research/train-playbooks.ts [--tasks A,B,webarena/0] [--webarena 0,11] (give one or both) --out DIR ` +
  `[--playbooks-out DIR] [--agent ${AGENT_CHOICES.join("|")}] [--model MODEL] [--full] ` +
  "[--max-oracle-retries N] [--facts on|off] [--shared-browser] [--parallel N | --max-parallel N] [--serial A,B,webarena/0] [--reset-serial]";

const split = (text: string | undefined) => (text ?? "").split(",").filter(Boolean);

export function readTrainOptions(argv: string[], deps: Deps) {
  const { values } = parseArgs({
    args: argv,
    options: {
      tasks: { type: "string" },
      webarena: { type: "string" },
      out: { type: "string" },
      "playbooks-out": { type: "string" },
      agent: { type: "string" },
      model: { type: "string" },
      full: { type: "boolean", default: false },
      "max-oracle-retries": { type: "string", default: "1" },
      facts: { type: "string", default: "on" },
      "shared-browser": { type: "boolean", default: false },
      parallel: { type: "string" },
      "max-parallel": { type: "string" },
      serial: { type: "string" },
      "reset-serial": { type: "boolean", default: false },
    },
  });
  const adapter = agentFor(values.agent ?? deps.defaultAgent());
  if (!adapter) throw new Error(USAGE);
  const model = values.model ?? (adapter.callerModel ? adapter.callerModel(deps) : adapter.defaultModel);
  const specs = [...split(values.tasks), ...split(values.webarena).map((id) => `webarena/${id}`)];
  if (specs.length === 0 || !values.out) throw new Error(USAGE);
  if (adapter.defaultModel !== null && !model) throw new Error(USAGE);
  const rawRetries = values["max-oracle-retries"].trim();
  const maxOracleRetries = /^\d+$/.test(rawRetries) ? Number(rawRetries) : Number.NaN;
  if (!Number.isInteger(maxOracleRetries) || maxOracleRetries < 0) throw new Error(USAGE);
  if (values.facts !== "on" && values.facts !== "off") throw new Error(USAGE);
  const explicitParallel = values.parallel !== undefined;
  if (explicitParallel && values["max-parallel"] !== undefined) {
    throw new Error("--max-parallel cannot be combined with --parallel");
  }
  const parsePosInt = (raw: string) => (/^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN);
  const asked = explicitParallel ? parsePosInt(values.parallel as string) : MAX_RUNNING;
  const askedMax =
    values["max-parallel"] === undefined ? Math.max(MAX_RUNNING, physicalCores()) : parsePosInt(values["max-parallel"]);
  if (!Number.isInteger(asked) || asked < 1 || !Number.isInteger(askedMax) || askedMax < 1) throw new Error(USAGE);
  const sharedBrowser = values["shared-browser"];
  if (sharedBrowser && process.env.WIZ_BROWSER_ENGINE) {
    throw new Error(`--shared-browser cannot be combined with WIZ_BROWSER_ENGINE=${process.env.WIZ_BROWSER_ENGINE}`);
  }
  const autoParallel = !explicitParallel;
  const parallel = autoParallel ? Math.min(asked, askedMax) : asked;
  const maxParallel = autoParallel ? Math.max(parallel, askedMax) : parallel;
  return {
    adapter,
    agent: adapter.name,
    model,
    full: values.full,
    specs,
    out: resolve(values.out),
    playbooksOut: resolve(values["playbooks-out"] ?? DEFAULT_PLAYBOOKS_DIR),
    maxOracleRetries,
    factsEnabled: values.facts === "on",
    sharedBrowser,
    parallel,
    maxParallel,
    autoParallel,
    serial: values.serial,
    resetSerial: values["reset-serial"],
  };
}

export type TrainOptions = ReturnType<typeof readTrainOptions>;
