/** Checks what results.jsonl already holds against this batch, and splits the runs to make into their queues. */

import { relative } from "node:path";
import { DEFAULT_AGENT } from "./agents/index.ts";
import type { ArmName } from "./browser-arms.ts";
import { cleanCommit } from "./commit.ts";
import { jsonLines } from "./shared.ts";
import type { Queued } from "./state.ts";
import { sourceFor } from "./tasks/index.ts";
import type { Deps, Job, Json } from "./types.ts";

/** HEAD and the runs already in results.jsonl, which have to be of this commit and agent. */
export function checkResults(
  out: string,
  results: string,
  agent: string,
  playbooksArm: string,
  playbooksHash: string | undefined,
  checkPlaybooksTree: boolean,
  sharedBrowser: boolean,
  arms: boolean,
  executor: string,
  deps: Deps,
) {
  if (!relative(process.cwd(), out).startsWith("..")) {
    try {
      deps.git("check-ignore", "-q", results);
    } catch {
      throw new Error("--out must be outside the repository or ignored by git");
    }
  }
  const commit = cleanCommit(deps, checkPlaybooksTree);
  const existing = jsonLines(results);
  const other = existing.find((row) => row.commit !== commit);
  if (other) throw new Error(`${results} has a run of commit ${other.commit}, not HEAD ${commit}. Use a new --out.`);
  const otherAgent = existing.find((row) => (row.agent ?? DEFAULT_AGENT) !== agent);
  if (otherAgent) {
    throw new Error(
      `${results} has a run of agent ${otherAgent.agent ?? DEFAULT_AGENT}, not ${agent}. Use a new --out.`,
    );
  }
  // Rows written before --playbooks existed ran with playbooks off; never mix them with --playbooks on|DIR.
  const otherPlaybooks = existing.find((row) => (row.playbooks ?? "off") !== playbooksArm);
  if (otherPlaybooks) {
    throw new Error(
      `${results} has a run of playbooks arm ${otherPlaybooks.playbooks ?? "off"}, not ${playbooksArm}. Use a new --out.`,
    );
  }
  if (playbooksHash !== undefined) {
    const otherHash = existing.find((row) => row.playbooks_hash !== playbooksHash);
    if (otherHash) {
      throw new Error(
        `${results} has a run of playbooks hash ${otherHash.playbooks_hash ?? "none"}, not ${playbooksHash}. Use a new --out.`,
      );
    }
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
  // A local row carries no executor, so rows written before --remote existed still resume.
  if (existing.some((row) => (row.executor ?? "local") !== executor)) {
    throw new Error(`${results} has a run that was not made by ${executor}. Use a new --out.`);
  }
  return { commit, existing };
}

/** The runs still to make, in the three queues they are started from. */
export interface Plan {
  queued: Queued[];
  exclusiveQueued: Queued[];
  later: Queued[];
}

/**
 * Refuses a run of a task whose one output folder already holds a run (of another model or profile): the new answer and
 * score would replace the old ones, and both lines would then count the new run's verdict.
 */
function refuseSecondRun(job: Job, existing: Json[]): void {
  if (sourceFor(job.kind).repeatable) return;
  const other = existing.find((row) => row.task === job.task);
  if (!other) return;
  throw new Error(
    `--out has a run of ${job.spec} by ${other.agent ?? DEFAULT_AGENT}, model ${other.model ?? "none"} (${other.profile}), and the task's output folder holds one run. Use a new --out.`,
  );
}

/** Splits the runs into done, parallel-safe, exclusive non-serial, and --serial runs. */
export function planRuns(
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
      if (!row) refuseSecondRun(job, existing);
      if (row) rows.push(row);
      else if (serial.has(job.spec)) later.push({ job, key });
      else if (sourceFor(job.kind).mustRunExclusively?.(job, deps)) exclusiveQueued.push({ job, key });
      else queued.push({ job, key });
    }
  }
  return { rows, queued, exclusiveQueued, later };
}
