/** Typed contracts for verify, inspect, playbook, and session service operations. */

import type { ConsoleEntry, NetworkEntry } from "../browser/index.ts";
import type { Downloaded } from "../core/types.ts";
import type {
  DistillSummary,
  Playbook,
  PlaybookMode,
  PlaybookScope,
  SiteLogin,
  SitePage,
  SiteProfile,
} from "../storage/playbook.ts";

export interface VerifyInput {
  session?: string;
  checks?: string[];
  playbook?: string;
  params?: Record<string, string>;
  allow_draft?: boolean;
  production?: boolean;
  read_whole?: boolean;
}

export interface CheckItemResult {
  check: string;
  verdict: "PASS" | "FAIL" | "INCONCLUSIVE";
  evidence: string;
  previous?: "PASS" | "FAIL" | "INCONCLUSIVE";
  regression?: "NEW FAIL" | "STILL FAILING" | "RECOVERED" | "PASS" | "INCONCLUSIVE" | "CHANGED";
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
  "list" | "get" | "save" | "approve" | "record" | "record_start" | "record_stop" | "memory" | "runs";

export interface PlaybookInput {
  action: PlaybookAction;
  id?: string;
  kind?: "playbook" | "site";
  session?: string;
  scope?: PlaybookScope;
  /** save options */
  from_session?: boolean;
  from_log?: string;
  title?: string;
  description?: string;
  start_url?: string;
  base_url?: string;
  domains?: string[];
  allowed_domains?: string[];
  mode?: PlaybookMode;
  viewport?: string;
  focus?: string[];
  skip?: string[];
  facts?: string[];
  params?: Record<string, string>;
  steps?: string[];
  checks?: string[];
  pages?: SitePage[];
  login?: SiteLogin;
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
}

export interface RunSummary {
  log: string;
  playbook?: string;
  status: string;
  browser_do: number;
  browser_act: number;
  jev_steps: number;
  jev_calls: number;
  jev_input_tokens: number;
  acts: Array<{ operation: string; target: string; value?: string; path: string; page_changed?: boolean }>;
  stops: Array<{ outcome: string; detail: string }>;
  replans: Array<{ checklist_edits?: string; note?: string }>;
}

export interface PlaybookResult {
  action: PlaybookAction;
  runs?: RunSummary[];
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
    status: string;
    mode: string;
    domains: string[];
    allowed_domains?: string[];
    params: string[];
    checks: number;
    scope: string;
  }>;
  playbook?: Playbook;
  site?: SiteProfile;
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
  "close" | "list" | "profile_login" | "profile_list" | "profile_delete" | "auth_save" | "auth_list" | "auth_delete";

export interface SessionInput {
  action: SessionAction;
  session?: string;
  status?: "done" | "blocked" | "budget" | "error" | "abandoned";
  reason?: string;
  /** Checklist item ids the host explicitly excuses when closing as done. */
  exempt_items?: string[];
  /** A non-PII lesson from this session, kept as a candidate for the user to approve. */
  lesson?: string;
  /** Set by `browser_do` with `close: true`: the close only follows Jev's DONE, which site memory does not count. */
  unconfirmed?: boolean;
  name?: string;
  url?: string;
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
  review?: RunReview;
  action: SessionAction;
  session?: string;
  status?: string;
  attempts?: number;
  log?: string;
  har?: string;
  screenshots?: string;
  verified?: unknown;
  sessions?: Array<{ id: string; url: string; goal: string; attempt: number }>;
  profiles?: string[];
  auths?: string[];
  note?: string;
}
