/** The state of one batch, shared by the modules that plan, run, score and report its runs. */

import type { ArmName } from "./browser-arms.ts";
import type { AgentAdapter, Deps, Job, Json, MemoryArm } from "./types.ts";

export type Queued = { job: Job; key: Json };

export interface Batch {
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
