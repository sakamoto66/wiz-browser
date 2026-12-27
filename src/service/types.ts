/**
 * Shared typed contracts for wiz-browser's 7 core verbs.
 * Both the MCP server (`src/mcp/`) and the 9-command CLI (`src/commands/`) call directly into `src/service/`.
 */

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

/** Approved site facts injected into Jev and returned to the host agent after stops (src/service/knowledge.ts). */
export interface SiteKnowledge {
  facts?: string[];
  note: string;
}

export type SessionMode = "normal" | "read_only";

export interface DoInput {
  goal?: string;
  url?: string;
  /** Optional deterministic DOM or `visual:` checks evaluated before reporting `done`. */
  checks?: string[];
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
  /** Experimental: this call uses the helper LLM instead of coming back to the caller. */
  hostless?: boolean;
  /** `hostless` with jobs.first_step = "host": the caller's first instruction. `goal` stays the user's request. */
  first_step?: string;
}

export type DoStatus =
  | "done"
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
  };
  /** Structured data extracted by Layer 4 when applicable (e.g. RETRIEVE tasks). */
  extracted?: unknown[] | null;
  /** The helper LLM's answer to the goal, on a `hostless` call it finished. */
  answer?: { status: "success" | "not_found" | "not_allowed" | "failed"; data: unknown[] };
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
