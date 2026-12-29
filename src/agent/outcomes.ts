/** Agent loop outcomes, budget, actor interface, options, and result types. */

import type { PageCheck, PointInfo } from "../browser/index.ts";
import type {
  Downloaded,
  HistoryEntry,
  NormalizedBox,
  Page,
  PlaybookStepTrace,
  ScannedListSummary,
} from "../core/types.ts";
import type { DrilldownResult } from "../scans/drilldown/types.ts";
import type { AuxSelection } from "./aux-config.ts";

// Why the loop handed control back to the host agent.
export const GOAL_REPORTED = "GOAL_REPORTED"; // Layer 2/3 reported goal done. Host checks the page; finish verifies.
export const BLOCKED = "BLOCKED";
export const STUCK = "STUCK"; // Actions in a row did not change the page.
export const ATTEMPT_BUDGET = "ATTEMPT_BUDGET";
export const NEEDS_HUMAN = "NEEDS_HUMAN"; // A person acts in the window: sign-in, codes, CAPTCHA.
export const NEEDS_VALUE = "NEEDS_VALUE"; // A field needs text and the plan holds no value for it.
export const ESCALATE = "ESCALATE"; // Control handed back to the host agent. `answer` continues the same attempt.
export const JEV_FAILED = "JEV_FAILED"; // No usable decision. Nothing was executed.
export const UNCERTAIN = "UNCERTAIN"; // A mutation may have happened. Never retried, never replanned.
export const READ_ONLY = "READ_ONLY"; // A read-only session refused the action. Nothing was executed.

type AgentOutcomeCode =
  | typeof GOAL_REPORTED
  | typeof NEEDS_VALUE
  | typeof NEEDS_HUMAN
  | typeof STUCK
  | typeof BLOCKED
  | typeof ESCALATE
  | typeof ATTEMPT_BUDGET
  | typeof READ_ONLY
  | typeof UNCERTAIN
  | typeof JEV_FAILED;

/** Outcomes after which the log keeps a page check, to tell a bot check or an error page from a plan problem. */
export const CHECKED_OUTCOMES = [BLOCKED, STUCK, ATTEMPT_BUDGET, NEEDS_HUMAN];

export const MISSING = "missing"; // A history entry for a missing/unobserved choice: nothing ran, but perception must see it.
export const STALE = "stale"; // A history entry for a choice the browser refused as stale: nothing ran.
export const REPEATED_CLICK = "repeated a click that sent a request without changing the page";

/** Per attempt. A replan starts a new attempt with a fresh budget. */
export class Budget {
  static readonly MAX_ACTIONS = 30;
  static readonly MAX_DECISIONS = 60;
  maxActions: number;
  maxDecisions: number;

  constructor(maxActions = Budget.MAX_ACTIONS, maxDecisions = Budget.MAX_DECISIONS) {
    this.maxActions = maxActions;
    this.maxDecisions = maxDecisions;
  }
}

/** What the loop needs from a browser. */
export interface Actor {
  observe(): Promise<Page>;
  /** Evaluation in the page; a browser without it has no search of a long page and cannot leave a field before a press. */
  evaluate?(expression: string): Promise<unknown>;
  /** Opens an address: a read, never an input. */
  goto?(url: string): Promise<void>;
  fresh(page: Page, action?: Page | null): Promise<boolean>;
  /** The names of the parts that differ from the observation, for the run log. */
  staleParts?(page: Page): Promise<string[]>;
  act(action: Page, page: Page, text?: string | null): Promise<void>;
  screenshot?(): Promise<Buffer>;
  screenshotJpeg?(quality?: number): Promise<string>;
  inspectPoint?(x: number, y: number): Promise<PointInfo | null>;
  check?(): Promise<PageCheck>;
  /** Parts of the page wiz-browser cannot see into, counted for the run log. */
  unseen?(): Promise<Record<string, number>>;
  /** New windows the page asked for since the last call. A browser that cannot open one lists them, so the log shows it. */
  ignoredWindows?(): Promise<string[]>;
  /** Whether the last act sent a request that is not a read, as a form or a save does. */
  sentRequest?(): Promise<boolean>;
  /** Files the last act downloaded, once. Needs a download directory. */
  takeDownloads?(): Downloaded[] | Promise<Downloaded[]>;
}

export interface AgentOptions {
  history?: HistoryEntry[];
  page?: Page | null;
  decisions?: number;
  onChange?: (page: Page) => void;
  onDecision?: (decisions: number) => void;
  memory?: {
    record(step: {
      from: unknown;
      to: unknown;
      kind: string;
      label: unknown;
      changed: boolean;
      inItem?: boolean;
    }): unknown;
    landmarks?(url: unknown): { intent: string; box: NormalizedBox; hits: number }[];
    recordLandmark?(url: unknown, intent: unknown, box: NormalizedBox): unknown;
  };
  readOnly?: { allow: string[] } | null;
  allowedDomains?: string[] | null;
  screenshots?: boolean;
  signal?: AbortSignal;
  /** Runtime auxiliary LLM / Vision model overrides (names from aux.json, or "off"). */
  aux?: AuxSelection;
  /** Optional URL/DOM/visual checks evaluated before accepting GOAL_REPORTED. */
  verifyChecks?: (page: Page) => Promise<{ ok: boolean; failed: string[] }>;
}

export interface AgentResult {
  outcome: AgentOutcomeCode | string;
  detail: string | null;
  page: Page;
  actions: number;
  decisions: number;
  elapsed_ms: number;
  field?: Record<string, unknown>;
  fields?: Record<string, unknown>[];
  /** Why Jev refused (JEV_FAILED), for the run log only. */
  jev?: Record<string, unknown>;
  /** Full list items collected by a read-only Layer 3 list scan. */
  list?: ScannedListSummary;
  /** Raw list-to-detail drilldown result collected automatically inside `browser_do`. */
  drilldown?: DrilldownResult;
  /** Visual Yes/No answer from Jev Vision when the goal asks a visual question. */
  visual?: { answer: boolean | string; confidence: number; noul?: number };
  /** Extracted answer produced by the optional opt-in auxiliary LLM after a scan. */
  extracted?: string;
  /** Per-step execution traces for structured Playbooks (Fast-Path, Jev fallback, human gates). */
  step_traces?: PlaybookStepTrace[];
}
