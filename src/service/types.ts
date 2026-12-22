/**
 * Shared typed contracts for wiz-browser's 7 core verbs.
 * Both the MCP server (`src/mcp/`) and the 9-command CLI (`src/commands/`) call directly into `src/service/`.
 */

import type { ChecklistReport, Item } from "../core/types.ts";
import type { Format as ExtractFormat, Kind as ExtractKind, Rows as ExtractRows } from "../extract/index.ts";

export type {
  CheckItemResult,
  InspectInput,
  InspectResult,
  InspectWhat,
  PlaybookAction,
  PlaybookInput,
  PlaybookResult,
  SessionAction,
  SessionInput,
  SessionResult,
  VerifyInput,
  VerifyResult,
} from "./types-ops.ts";

import type { RunReview } from "./types-ops.ts";

/** What the host agent reads before it writes or corrects a checklist (src/service/knowledge.ts). */
export interface SiteKnowledge {
  facts?: string[];
  note: string;
}

export type SessionMode = "normal" | "read_only";

export interface DoInput {
  goal?: string;
  url?: string;
  /**
   * Set by the MCP dispatch layer (not part of the MCP schema): a new session's first MCP call
   * always pauses at needs_plan after opening the page, so the host writes the checklist from
   * the opened page. Direct service/CLI callers do not set this.
   */
  via_mcp?: boolean;
  /** The host agent's checklist. With a checklist, the attempt works toward those items instead of ordered steps. */
  checklist?: Item[];
  /** Explicit completion of host/human items after their work is done; Jev cannot set these. */
  completed_items?: string[];
  /**
   * Delta edits to the session checklist (or to `checklist` when both are given): exempt/remove delete
   * by id, upsert replaces by id in place or appends. Lets a replan resend only what changed.
   */
  checklist_edits?: { upsert?: Item[]; exempt?: string[]; remove?: string[] };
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
  note?: string;
  /** A fact about this kind of page worth keeping for later runs (a format, a quirk). Saved to site memory; `note` is not. */
  lesson?: string;
  restart?: boolean;
  human_done?: boolean;
  close?: boolean;
}

export type DoStatus =
  | "done"
  | "needs_plan"
  | "plan_invalid"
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

export interface DoResult {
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
    pending_items?: string[];
  };
  compared?: Record<string, unknown>;
  collected?: Record<string, unknown>;
  checklist?: ChecklistReport;
  /**
   * What changed since the previous browser_do return on this session. When the page text is
   * unchanged it is omitted from this return (`text`/`elements` absent) and was already sent before.
   */
  delta?: {
    checklist_newly_done?: string[];
    page_url_changed: boolean;
    page_text_changed: boolean;
    text_unchanged?: boolean;
  };
  /** A new session's page and field list, sent with `needs_plan` so the host agent can write items. */
  plan_request?: {
    goal: string;
    url: string;
    title: string;
    fields: Record<string, unknown>[];
    format: string[];
    /** List-shape evidence detected deterministically from the opened page, for writing enumeration items. */
    page_evidence?: {
      scrollable: boolean;
      pagination_controls: string[];
      terminal_markers: string[];
      visible_actions: number;
    };
    /** A starting checklist skeleton for whole-list goals; the host edits, exempts, or replaces it freely. */
    suggested_items?: Item[];
    /** The approved facts for this page. */
    site_knowledge?: SiteKnowledge;
  };
  /** After a stop: the facts for the page it stopped on. */
  site_knowledge?: SiteKnowledge;
  matched_playbook?: string;
  matched_site?: string;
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

type ActKind = "navigate" | "click" | "fill" | "select" | "scroll" | "press" | "wait" | "upload" | "tab";

export interface ActInput {
  session?: string;
  action: ActKind;
  target?: string;
  /** Locate and act via Jev Vision `box` instead of DOM index. */
  visual_target?: string;
  text?: string;
  url?: string;
  direction?: "down" | "up";
  key?: string;
  file?: string;
  tab?: number;
  /** Hand control straight back to Jev (`browser_do`) after this action. */
  resume?: boolean;
}

export interface ActResult {
  session: string;
  ok: boolean;
  stale?: boolean;
  uncertain?: boolean;
  /** A deterministic guard (numeric mismatch or password-form submit) refused the press; nothing ran. */
  refused?: string;
  action_summary: string;
  url: string;
  title: string;
  text?: string;
  elements?: string[];
  resumed?: DoResult;
  exit_code?: number;
}
