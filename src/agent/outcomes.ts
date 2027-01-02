/** Agent loop outcomes, budget, actor interface, options, and result types. */

import type { PageCheck, PointInfo } from "../browser/index.ts";
import type {
  CheckItemRecord,
  Downloaded,
  HistoryEntry,
  NormalizedBox,
  Page,
  PlaybookStepTrace,
  ScannedListSummary,
  StoppedByInfo,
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
export const STOP_CONDITION = "STOP_CONDITION"; // A `stop_if` rule or `action="stop"` step stopped the run intentionally.
export const CHECK_FAILED = "CHECK_FAILED"; // A strict assertion or exhausted completion gate failed.
export const CHECK_INCONCLUSIVE = "CHECK_INCONCLUSIVE"; // A strict assertion, guard, or branch condition was inconclusive.

type AgentOutcomeCode =
  | typeof GOAL_REPORTED
  | typeof STOP_CONDITION
  | typeof CHECK_FAILED
  | typeof CHECK_INCONCLUSIVE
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
  act(action: Page, page: Page, text?: string | null, token?: unknown): Promise<void>;
  /** PressGate token mouths (press-safety section 5); absent on browsers with no gate. */
  mintPressToken?(): unknown;
  requirePressGate?(): void;
  dropPressToken?(token: unknown): void;
  /** Told of each non-read request as it is observed; absent on browsers with no sent tracking. */
  watchSent?(callback: () => void): void;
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
  takeDialogs?(): string[];
}

export interface AgentOptions {
  history?: HistoryEntry[];
  /** The host called again after an earlier call stopped, so the stuck guards count from here. */
  resumed?: boolean;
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
  /** Evaluates a list of predicate strings with the unified evaluator (read-only). */
  evalChecks?: (
    page: Page,
    checks: string[],
    options?: {
      sinceTs?: number;
      stepId?: string;
      stepIndex?: number;
      phaseIndex?: number;
      shortCircuitOnFail?: boolean;
      skipNonDeterministic?: boolean;
      waitMs?: number;
    },
  ) => Promise<{
    verdict: "PASS" | "FAIL" | "INCONCLUSIVE";
    items: CheckItemRecord[];
    failed: string[];
    page: Page;
  }>;
  /** Test seam: clock and sleep overrides for deterministic wait_ms tests. */
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Session-scoped completed downloads accumulated across acts. */
  downloads?: Downloaded[];
  /** Called before a press runs: persist the pending press record; false means the press must not run. */
  savePress?: () => boolean;
  /** Saves the commit upgrade of one record seen sending, without rewriting the rest of the session. */
  savePressUpgrade?: (seq: number) => void;
  /** This call restarts the attempt (browser_do `restart: true`). */
  restart?: boolean;
  /** The host's note for this call (browser_do `note`), kept apart from page text in confirmations. */
  note?: string;
  /** Persistent step traces carried across session pauses/resumes. */
  stepTraces?: PlaybookStepTrace[];
  /** Persistent check items carried across session pauses/resumes. */
  checkItems?: CheckItemRecord[];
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
  /** Per-step execution traces for structured Playbooks (Fast-Path, Jev fallback, human gates, assert/branch/stop/skip). */
  step_traces?: PlaybookStepTrace[];
  /** Detailed check verdicts evaluated during this run (and carried from prior paused steps). */
  check_items?: CheckItemRecord[];
  /** Stop details when outcome is STOP_CONDITION. */
  stopped_by?: StoppedByInfo;
  /** Completed downloads captured during this attempt/session. */
  downloads?: Downloaded[];
  /** Committed presses recorded in the ledger (press-safety section 4), for the host. */
  presses?: import("../core/types.ts").PressSummary[];
}
