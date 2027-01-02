/**
 * Shared typed contracts for wiz-browser's 7 core verbs.
 * Both the MCP server (`src/mcp/`) and the 9-command CLI (`src/commands/`) call directly into `src/service/`.
 */

import type { Downloaded, OnFail, PlaybookStepTrace, ScannedListSummary, StoppedByInfo } from "../core/types.ts";
import type { Format as ExtractFormat, Kind as ExtractKind, Rows as ExtractRows } from "../extract/index.ts";
import type { PlaybookKind, StopRuleInput } from "../storage/playbook.ts";

export type {
  CheckItemResult,
  InspectInput,
  InspectResult,
  InspectWhat,
  PlaybookAction,
  PlaybookBatchItemResult,
  PlaybookBatchSummary,
  PlaybookInput,
  PlaybookResult,
  SessionAction,
  SessionInput,
  SessionResult,
  VerifyInput,
  VerifyResult,
} from "./types-ops.ts";

import type { CheckItemResult, RunReview } from "./types-ops.ts";

/** Approved site facts injected into Jev and returned to the host agent after stops (src/service/knowledge.ts). */
export interface SiteKnowledge {
  facts?: string[];
  note: string;
}

export type SessionMode = "normal" | "read_only";

export interface CheckpointInput {
  expect: string[];
  on_fail?: OnFail;
  reason?: string;
}

export interface DoPhaseInput {
  id?: string;
  goal: string;
  /** Strict unless `on_fail` says otherwise. */
  checkpoints?: CheckpointInput[];
  stop_if?: StopRuleInput[];
  wait_ms?: number;
}

export interface DoInput {
  goal?: string;
  url?: string;
  /** Final checkpoints; `on_fail` defaults to `continue_work`. */
  checkpoints?: CheckpointInput[];
  /** Optional global deterministic stop rules (OR across rules, AND inside `when`). */
  stop_if?: StopRuleInput[];
  /** Optional multi-phase ad-hoc checkpoints executed sequentially within 1 call. */
  phases?: DoPhaseInput[];
  /** Read-only observe polling timeout (ms, 0..10000) for async assertions. */
  wait_ms?: number;
  /** Resume past an `action="stop"` pause step to continue with the next step. */
  resume_stop?: boolean;
  values?: Record<string, string>;
  files?: Record<string, string>;
  playbook?: string;
  params?: Record<string, string>;
  allow_draft?: boolean;
  mode?: SessionMode;
  allow_domains?: string[];
  allow_controls?: string[];
  focus?: string[];
  skip?: string[];
  read?: string[];
  max_actions?: number;
  download_dir?: string;
  har?: string | boolean;
  screenshots?: boolean;
  session?: string;
  profile?: string;
  auth?: string;
  headed?: boolean;
  /** A browser name: a built-in or one from browsers.json. */
  browser?: string;
  /** Auxiliary LLM model name from aux.json, or "off" to disable for this call. */
  aux?: string;
  /** Auxiliary vision model name from aux.json (requires vision: true), or "off" to disable for this call. */
  aux_vision?: string;
  note?: string;
  /** A fact about this kind of page worth keeping for later runs (a format, a quirk). Saved to site memory; `note` is not. */
  lesson?: string;
  restart?: boolean;
  human_done?: boolean;
  close?: boolean;
}

export type DoStatus =
  | "done"
  | "stopped"
  | "check_failed"
  | "check_inconclusive"
  | "needs_value"
  | "needs_human"
  | "escalate"
  | "stuck"
  | "blocked"
  | "read_only"
  | "uncertain"
  | "budget"
  | "jev_failed"
  | "error";

export interface DoDrilldownResult {
  matched: number;
  visited: number;
  notes: string[];
  file: string;
  columns: string[];
  lines: number;
  preview: string[];
}

export interface DoPageExtractResult {
  file?: string;
  tables_file?: string;
  table_rows?: number;
  preview: string;
  notes: string[];
}

export interface DoPlaybookStats {
  steps_total: number;
  fast_path_steps: number;
  jev_fallback_steps: number;
  human_steps: number;
  checkpoint_steps?: number;
  branch_steps?: number;
  skipped_steps?: number;
  jev_calls: number;
  elapsed_ms: number;
}

export interface DoTrialDiagnostics {
  steps: PlaybookStepTrace[];
  jev_calls: number;
  skip_candidates: string[];
}

export interface DoResult {
  /** Committed presses recorded in this session (press-safety section 4); a re-run may repeat them. */
  presses?: import("../core/types.ts").PressSummary[];
  /** A playbook run that reported `done` with no final checkpoint: nothing checked that it completed. */
  unconfirmed?: string;
  /** Playbooks and site profiles left out of this run because they cannot be read, `allowed_domains` included. */
  broken_files?: string[];
  /** With `close: true`: the material for keeping what the run taught. */
  review?: RunReview;
  status: DoStatus;
  session: string;
  url: string;
  title: string;
  attempt: number;
  actions: string[];
  text?: string;
  elements?: string[];
  needs?: {
    why?: string;
    field?: Record<string, unknown>;
    fields?: Record<string, unknown>[];
  };
  /**
   * What changed since the previous browser_do return on this session. When the page text is
   * unchanged it is omitted from this return (`text`/`elements` absent) and was already sent before.
   */
  delta?: {
    page_url_changed: boolean;
    page_text_changed: boolean;
    text_unchanged?: boolean;
  };
  /** After a stop: the facts for the page it stopped on. */
  site_knowledge?: SiteKnowledge;
  /** Full deduplicated items from a read-only Layer 3 list scan (across scrolls, virtual rows, load-more, or pages). */
  list?: ScannedListSummary;
  /** Automatic list-to-detail drilldown summary (TSV file path + preview). */
  drilldown?: DoDrilldownResult;
  /** Jev Vision Yes/No answer when the goal asks a visual question. */
  visual?: { answer: boolean | string; confidence: number; noul?: number };
  /** Deterministic page text / table file extraction when truncated or tabular. */
  page_extract?: DoPageExtractResult;
  /** Extracted answer produced by the optional opt-in auxiliary LLM after a scan or visual read. */
  extracted?: string;
  matched_playbook?: string;
  matched_site?: string;
  /** Suggested approved Playbook id when no `playbook` was explicitly specified. */
  suggested_playbook?: string;
  /** Playbook kind (`"workflow"` or `"e2e"`). */
  kind?: PlaybookKind;
  /** True when all checks passed, false when any failed, null when none failed and any was inconclusive. */
  verified?: boolean | null;
  /** Detailed check verdicts when checks or assertions ran (ad-hoc or Playbook). */
  checks?: CheckItemResult[];
  /** Stop details when `status` is `"stopped"`. */
  stopped_by?: StoppedByInfo;
  /** Completed downloads captured during this call/session. */
  downloads?: Downloaded[];
  /** Regression status when an `e2e` / checked Playbook ran. */
  regression?: "ACCEPT" | "REJECT" | "NO REGRESSION" | "REGRESSION" | "NOT CONFIRMED";
  /** Structured values extracted according to the Playbook's `[output]` spec. */
  output?: Record<string, unknown>;
  /** Execution stats for Playbook runs (Fast-Path vs Jev fallback counts). */
  stats?: DoPlaybookStats;
  /** Tuning diagnostics returned during `allow_draft: true` trial runs. */
  trial_diagnostics?: DoTrialDiagnostics;
  signals_count?: number;
  closed?: boolean;
  log?: string;
  har?: string;
  screenshots?: string;
  exit_code?: number;
}

export type ReadMode = "summary" | "elements" | "extract" | "drilldown" | "visual";

export interface ReadInput {
  session?: string;
  mode?: ReadMode;
  /** Filter elements by keyword/role (mode="elements"). */
  query?: string;
  all?: boolean;
  read_kinds?: string[];
  /** mode="extract" options */
  kind?: ExtractKind;
  within?: string;
  columns?: string[];
  table?: number;
  rows?: ExtractRows;
  expect_count?: number;
  format?: ExtractFormat;
  out?: string;
  /** mode="drilldown" options */
  match?: string;
  link_text?: string;
  fields?: string[];
  max_items?: number;
  more?: string;
  /** mode="visual" options */
  question?: string;
  choices?: string[];
}

export interface ReadResult {
  session: string;
  url: string;
  title: string;
  mode: ReadMode;
  text?: string;
  regions?: string[];
  /** `text` is not the whole page. */
  hint?: string;
  elements?: string[];
  total_elements?: number;
  extraction?: {
    result: string;
    count: number;
    columns: string[];
    missing_columns: string[];
    notes: string[];
    formatted?: string;
    records?: Record<string, string>[];
    out?: string;
  };
  drilldown?: {
    matched: number;
    visited: number;
    notes: string[];
    /** The rows, tab-separated with a header line. Removed when the session is closed. */
    file: string;
    columns: string[];
    /** Data lines in `file`. */
    lines: number;
    preview: string[];
  };
  visual?: {
    answer: boolean | string;
    confidence: number;
    noul?: number;
  };
  exit_code?: number;
}
