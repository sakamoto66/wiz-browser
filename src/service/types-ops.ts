/** Typed contracts for verify, inspect, playbook, and session service operations. */

import type { ConsoleEntry, NetworkEntry } from "../browser/index.ts";
import type { CheckItemRecord, Downloaded, StopRule } from "../core/types.ts";
import type {
  DistillSummary,
  Playbook,
  PlaybookFallback,
  PlaybookKind,
  PlaybookMode,
  PlaybookOutput,
  PlaybookScope,
  PlaybookStepInput,
  SiteLogin,
  SitePage,
  SiteProfile,
  StopRuleInput,
} from "../storage/playbook.ts";

export type CheckItemResult = CheckItemRecord;

export interface VerifyInput {
  session?: string;
  expect?: string[];
  playbook?: string;
  params?: Record<string, string>;
  allow_draft?: boolean;
  production?: boolean;
  read_whole?: boolean;
  aux?: string;
  aux_vision?: string;
}

export interface VerifyResult {
  session: string;
  url: string;
  overall: "ACCEPT" | "REJECT" | "NOT CONFIRMED" | "NO REGRESSION" | "REGRESSION";
  items: CheckItemResult[];
  playbook?: string;
  exit_code?: number;
}

export type InspectWhat = "tabs" | "console" | "network" | "downloads";

export interface InspectInput {
  session?: string;
  what: InspectWhat;
  tab_action?: "list" | "switch" | "new" | "close";
  tab_index?: number;
  url?: string;
  filter?: string;
}

export interface InspectResult {
  session: string;
  what: InspectWhat;
  tabs?: { index: number; active: boolean; url: string; title: string }[];
  console?: ConsoleEntry[];
  network?: NetworkEntry[];
  downloads?: Downloaded[];
  note?: string;
  exit_code?: number;
}

export type PlaybookAction =
  | "list"
  | "get"
  | "save"
  | "approve"
  | "delete"
  | "record"
  | "record_start"
  | "record_stop"
  | "memory"
  | "runs"
  | "run_batch";

/** Nested definition object for `browser_playbook(action: "save", spec: {...})`. */
interface PlaybookSaveSpec {
  kind?: PlaybookKind;
  title?: string;
  description?: string;
  url?: string;
  start_url?: string;
  base_url?: string;
  domains?: string[];
  allowed_domains?: string[];
  mode?: PlaybookMode;
  fallback?: PlaybookFallback;
  wait_ms?: number;
  no_checkpoint_reason?: string;
  viewport?: string;
  focus?: string[];
  skip?: string[];
  facts?: string[];
  params?: Record<string, string>;
  stop_if?: StopRuleInput[];
  steps?: PlaybookStepInput[];
  output?: PlaybookOutput;
  pages?: SitePage[];
  login?: SiteLogin;
}

/** `spec` fields may also be given flat; `kind` and `url` mean other things at the top level. */
export interface PlaybookInput extends Omit<PlaybookSaveSpec, "kind" | "url"> {
  action: PlaybookAction;
  id?: string;
  target_type?: "playbook" | "site";
  kind?: "playbook" | "site" | PlaybookKind;
  /** Playbook purpose: `"workflow"` (default, fast) or `"e2e"` (strict UI test + regression tracking). */
  playbook_kind?: PlaybookKind;
  session?: string;
  scope?: PlaybookScope;
  /** Nested save specification (preferred MCP schema). */
  spec?: PlaybookSaveSpec;
  /** save options (flat form kept for CLI/internal callers): the other fields come from the save spec. */
  from_session?: boolean;
  from_log?: string;
  /** record / record_start / record_stop options */
  url?: string;
  profile?: string;
  chrome?: string;
  save?: boolean;
  max_minutes?: number;
  /** memory options, and the site of `runs` when there is no id */
  host?: string;
  clear?: boolean;
  /** With approve (and url): the candidate lesson that becomes a fact. With memory + clear: the one to reject. */
  lesson?: string;
  /** run_batch options: single playbook + items, explicit playbooks suite, or site shorthand. */
  playbook?: string;
  items?: Array<Record<string, string>>;
  playbooks?: Array<{ id: string; params?: Record<string, string> }>;
  site?: string;
  auth?: string;
  headed?: boolean;
  browser?: string;
  aux?: string;
  aux_vision?: string;
  stop_on_error?: boolean;
  stop_on_stopped?: boolean;
  stop_on_uncertain?: boolean;
}

export interface PlaybookBatchItemResult {
  index: number;
  playbook: string;
  status: string;
  /** Committed presses of this item; closing the item discards its ledger (press-safety section 4). */
  presses?: import("../core/types.ts").PressSummary[];
  verified?: boolean | null;
  regression?: "ACCEPT" | "REJECT" | "NO REGRESSION" | "REGRESSION" | "NOT CONFIRMED";
  output?: Record<string, unknown>;
  why?: string;
  checks?: CheckItemResult[];
  log?: string;
}

export interface PlaybookBatchSummary {
  total: number;
  ran: number;
  passed: number;
  stopped: number;
  check_failed: number;
  check_inconclusive: number;
  exec_failed: number;
  failed: number;
  uncertain: number;
  needs_human: number;
  regressions: number;
  total_fast_path_steps: number;
  total_jev_calls: number;
  elapsed_ms: number;
  stopped_early?: string;
  results: PlaybookBatchItemResult[];
}

export interface RunSummary {
  log: string;
  playbook?: string;
  status: string;
  browser_do: number;
  jev_steps: number;
  jev_calls: number;
  jev_input_tokens: number;
  stops: Array<{ outcome: string; detail: string }>;
  replans: Array<{ note?: string }>;
}

export interface PlaybookResult {
  action: PlaybookAction;
  runs?: RunSummary[];
  batch?: PlaybookBatchSummary;
  sites?: Array<{
    site: string;
    title: string;
    status: string;
    base_url: string;
    domains: string[];
    allowed_domains?: string[];
    login_required?: boolean;
    playbooks: string[];
    scope: string;
  }>;
  playbooks?: Array<{
    id: string;
    title: string;
    kind: PlaybookKind;
    status: string;
    mode: string;
    domains: string[];
    allowed_domains?: string[];
    params: string[];
    checkpoints: number;
    facts?: string[];
    stop_if?: StopRule[];
    scope: string;
  }>;
  playbook?: Playbook;
  site?: SiteProfile;
  deleted?: string;
  site_playbooks?: string[];
  /** Playbooks and site profiles left out because they cannot be read. */
  broken_files?: string[];
  memory?: {
    hosts?: { host: string; pages: number; operations: number; worked: number }[];
    host?: string;
    lines?: string[];
    removed?: number;
  };
  record_log?: string;
  counts?: Record<string, number>;
  distill_summary?: DistillSummary;
  note?: string;
}

export type SessionAction =
  | "close"
  | "list"
  | "diagnostics"
  | "profile_login"
  | "profile_list"
  | "profile_delete"
  | "auth_save"
  | "auth_list"
  | "auth_delete";

export interface SessionInput {
  action: SessionAction;
  session?: string;
  status?: "done" | "stopped" | "failed" | "blocked" | "budget" | "error" | "abandoned";
  reason?: string;
  /** A non-PII lesson from this session, kept as a candidate for the user to approve. */
  lesson?: string;
  /** Set by `browser_do` with `close: true`: the close only follows Jev's DONE, which site memory does not count. */
  unconfirmed?: boolean;
  /** Internal: keep temporary result files (drilldown/page_extract) for TTL sweep when `close: true` returned paths. */
  keep_results?: boolean;
  name?: string;
  url?: string;
  /** Diagnostics options (`action: "diagnostics"`). */
  what?: "console" | "network";
  filter?: string;
  /** The browser whose saved profiles the `profile_*` actions work on. Default: as `browser_do` would choose. */
  browser?: string;
  chrome?: string;
}

/** The material for keeping what a closed run taught (src/service/review.ts). */
export interface RunReview {
  outcome: "success" | "failure";
  tried: string[];
  worked_before?: { source: string; steps: string[] };
  next: string;
}

export interface SessionResult {
  /** Committed presses recorded before the session closed (press-safety section 4). */
  presses?: import("../core/types.ts").PressSummary[];
  review?: RunReview;
  action: SessionAction;
  session?: string;
  status?: string;
  attempts?: number;
  log?: string;
  har?: string;
  screenshots?: string;
  verified?: unknown;
  what?: "console" | "network";
  console?: ConsoleEntry[];
  network?: NetworkEntry[];
  sessions?: Array<{ id: string; url: string; goal: string; attempt: number }>;
  profiles?: string[];
  auths?: string[];
  note?: string;
}
