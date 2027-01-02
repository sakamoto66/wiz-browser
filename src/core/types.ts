/** Shared data shapes. Pages and actions are the plain objects produced by assets/snapshot/. */

import type {
  CheckItemRecord,
  ModelCall,
  PerceptionRequest,
  PerceptionResult,
  StopRule,
  ZoneKind,
} from "./types-v3.ts";

export * from "./types-v3.ts";

// biome-ignore lint/suspicious/noExplicitAny: pages come from the page script as untyped JSON.
export type Page = Record<string, any>;
// biome-ignore lint/suspicious/noExplicitAny: actions come from the page script as untyped JSON.
export type Action = Record<string, any>;

/** The model gave no usable decision. Nothing was executed. */
export class PolicyError extends Error {
  override name = "PolicyError";
  /** Why the model refused, for the run log only (such as Jev's HTTP status, request size and error body). */
  readonly diagnostic: Record<string, unknown> | null;
  constructor(message: string, diagnostic: Record<string, unknown> | null = null) {
    super(message);
    this.diagnostic = diagnostic;
  }
}

/** A decision no longer refers to the observed page. Nothing was executed. */
export class StalePage extends Error {
  override name = "StalePage";
  /** What differed from the observation, for the run log only (such as url, scroll, scope_text). */
  readonly changed: string[];
  constructor(message: string, changed: string[] = []) {
    super(message);
    this.changed = changed;
  }
}

/** A browser mutation may have happened. It must never be retried. */
export class MutationUncertain extends Error {
  override name = "MutationUncertain";
}

/** Action kinds that can change the page or the service behind it (press-safety section 5). */
export const MUTATING_PRESS_KINDS: ReadonlySet<string> = new Set([
  "click",
  "click_box",
  "fill",
  "fill_box",
  "select",
  "press",
  "upload",
]);

/** A mutating Browser.act ran without the press ledger's one-time token. Nothing was executed. */
export class UnrecordedPress extends Error {
  override name = "UnrecordedPress";
}

/** Identity of one control on one page (docs/design/press-safety.md section 1). */
export interface ControlRef {
  kind: string;
  role: string;
  label: string;
  /** Row distinguisher (detail link or heading), else the observed context, else the region. */
  scope: string;
  /** Frame URL shape; empty for the top document. Frame numbers are reassigned, so they are not used. */
  frame: string;
  /** Form identifier; empty outside a form. */
  form: string;
  node: number;
  /** Hash of the document's time origin; nodes from different loads cannot be compared. */
  documentId: number;
}

/** One recorded press (press-safety section 4). Hashes only; never a value. */
export interface PressEntry {
  seq: number;
  ref: ControlRef;
  url: string;
  goalHash: string;
  call: number;
  attempt: number;
  step?: number;
  /** Pre-press judgement; upgraded to "commit" when a non-GET request is observed after the press. */
  effect: "view" | "local" | "commit";
  inputsHash: string | null;
  valueHash?: string | null;
  state: "pending" | "sent" | "not_sent" | "unknown";
  changed: boolean | null;
}

/** How often the goal asks for one control to be pressed, counted across calls. */
interface PressCount {
  ref: ControlRef;
  url: string;
  goalHash: string;
  asked: number;
}

/** The ledger as saved in the session state (plan.press_ledger). */
export interface PressLedgerData {
  v: 1;
  nextSeq: number;
  call: number;
  entries: PressEntry[];
  counts: PressCount[];
}

/** One committed press as reported back to the host (redacted by the caller). */
export interface PressSummary {
  seq: number;
  label: string;
  url: string;
  scope: string;
  state: string;
  changed: boolean | null;
}

/** An independent check of the final page. Only research tasks supply one; it never sees the agent's DONE. */
export interface Verdict {
  success: boolean | null;
  evidence: unknown;
}

export class Decision {
  operation: string;
  /** null only for DONE, NEEDS_HUMAN, BLOCKED, and NOT_VISIBLE */
  action: Action | null;
  /** Lowest confidence behind this choice, when the chooser reports one */
  confidence: number | null;
  /** For TYPE_TEXT: one of Claude's values; for UPLOAD_FILE: one of Claude's file paths. Never model-written. null: none fits */
  text: string | null;
  /** For NOT_VISIBLE: the operation whose target was not observed */
  wanted: string | null;
  /** For CLICK: how likely the press finalizes, when the chooser was asked. */
  finalizes: number | null = null;

  constructor(
    operation: string,
    action: Action | null = null,
    options: {
      confidence?: number | null;
      text?: string | null;
      wanted?: string | null;
    } = {},
  ) {
    this.operation = operation;
    this.action = action;
    this.confidence = options.confidence ?? null;
    this.text = options.text ?? null;
    this.wanted = options.wanted ?? null;
  }
}

/** What an unmet `checkpoint` does. */
export type OnFail = "stop" | "continue_work" | "human" | "warn";

export interface Checkpoint {
  expect: string[];
  on_fail: OnFail;
  reason?: string;
}

export interface PlanStep {
  id?: string;
  what: string;
  actor: "agent" | "human";
  action?: "click" | "fill" | "select" | "upload" | "goto" | "stop" | "branch" | "checkpoint";
  on_fail?: OnFail;
  target?: string;
  role?: string;
  within?: string;
  value?: string;
  expect?: string[];
  when?: string[];
  on_inconclusive?: "stop" | "skip";
  then_goto?: string;
  else_goto?: string;
  next?: string;
  reason?: string;
  wait_ms?: number;
  phase_index?: number;
}

export interface PlaybookStepTrace {
  index: number;
  id?: string;
  what: string;
  mode: "fast_path" | "jev_fallback" | "human" | "checkpoint" | "branch" | "stop" | "skipped" | "failed";
  reason?: string;
  branch_to?: string;
  checks?: CheckItemRecord[];
}

export interface Plan {
  goal: string;
  values: Value[];
  /** Files Claude allows the run to upload: label and absolute path. Jev chooses a label, never a path. */
  files?: Value[];
  notes?: string[];
  /** Claude's answers to Jev's questions (`wiz-browser answer`). They continue the same attempt, so Jev sees them. */
  instructions?: string[];
  attempt?: number;
  service?: { description: string; facts: string[] } | null;
  /** Final checkpoints of `browser_do(checkpoints)`, judged when the run claims completion. */
  checkpoints?: Checkpoint[];
  /** Unmet `warn` checkpoints of this attempt, by place. */
  checkpoint_warnings?: Record<string, { verdict: "FAIL" | "INCONCLUSIVE"; message: string }>;
  /** Optional global stop conditions evaluated on every observation (deterministic only, OR across rules). */
  stop_if?: StopRule[];
  /** Default fallback mode when a structured Playbook target is missing/ambiguous. */
  fallback?: "jev" | "none";
  /** Read-only observe polling timeout (ms, 0..10000) for async assertion settling. */
  wait_ms?: number;
  /** Structured Playbook steps for Layer 3 Fast-Path + `[person]` human gates + Layer 2 Jev fallback. */
  steps?: PlanStep[];
  /** Next Playbook step index to execute (0-based). */
  step_cursor?: number;
  /** Playbook step index currently paused at `NEEDS_HUMAN`. */
  awaiting_human_cursor?: number;
  /** Playbook step index just completed by `human_done: true`. */
  human_step_done_cursor?: number;
  /** Playbook step index paused at `action = "stop"`, or run and stopped by `next = "$stop"`, awaiting `resume_stop: true`. */
  awaiting_stop_cursor?: number;
  /** Field labels the last call stopped on (`needs_value`); a corrected `values` entry for one is accepted. */
  awaiting_value_fields?: string[];
  /** Labels of `values` kept from before a new goal or URL: they do not answer a collect goal, so its scan runs. */
  stale_values?: string[];
  /** URLs of lists a collect scan could not hand over whole: a held answer never skips the scan there. */
  unread_lists?: string[];
  /** Timestamp (ms) when the current attempt started (scopes attempt-level telemetry checks). */
  attempt_started_ts?: number;
  /** Timestamp (ms) when the last acting step started (scopes a following checkpoint's telemetry conditions). */
  step_started_ts?: number;
  /** Playbook kind (`"workflow"` or `"e2e"`). */
  playbook_kind?: "workflow" | "e2e";
  /** The attempt whose last change may or may not have happened. Going on needs a restart. */
  uncertain_attempt?: number;
  /** URLs where a previous attempt replanned without navigating away; never sent to Jev. */
  whole_urls?: string[];
  /** List scans that pressed or sent for a goal, so a later call does not do it again; never sent to Jev. */
  scanned?: string[];
  /** Recorded presses across calls (press-safety section 4); never sent to Jev. */
  press_ledger?: PressLedgerData;
  /** How far each list scan got, by URL and goal. Kept even when the scan failed; never sent to Jev. */
  list_coverage?: import("./types-v3.ts").SavedCoverage[];
  /** URLs where viewport-first already fell back to the whole page in this session; never sent to Jev. */
  missed_viewport_urls?: string[];
}

export interface Value {
  label: string;
  value: string;
}

// biome-ignore lint/suspicious/noExplicitAny: history entries are logged as they are.
export type HistoryEntry = Record<string, any>;

type ClaimVerdict = "MET" | "NOT_MET" | "UNKNOWN";

/** Normalized viewport bounding box returned by Jev Vision `box` questions (0..1 from top-left). */
export interface NormalizedBox {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface VisualLocateResult {
  visible: number;
  box: NormalizedBox | null;
  confidence: number;
}

export interface VisualQueryResult {
  noul?: number;
  choice?: string;
  confidence: number;
}

export interface VisualClaimVerdict {
  verdict: ClaimVerdict;
  confidence: number;
}

export interface Policy {
  name: string;
  /** Appended before validation, so rejected responses are still logged. */
  calls: ModelCall[];
  /** Structured policy events flushed to the run recorder alongside model calls. */
  events?: { type: string; fields: Record<string, unknown> }[];
  config(): Record<string, unknown>;
  /** Layer 2 parallel perception: goal_done (noul), has_blocker (noul), per-candidate score (0..4), optional dest_Ai & fill_value. */
  perceive(request: PerceptionRequest): Promise<PerceptionResult>;
  /** Stage-1 zone routing when usable actions > 34. */
  scoreZones?(
    goal: string,
    page: { url: string; title: string },
    zoneSummaries: Partial<Record<ZoneKind, string>>,
  ): Promise<Partial<Record<ZoneKind, number>>>;
  /** Kept for Decline / Read / Drilldown / Verify subsystems. */
  decline?(page: Page, plan: Plan, controls: { key: string; label: string }[]): Promise<{ key: string; noul: number }>;
  detailLink?(
    row: string,
    links: { key: string; name: string; path: string }[],
  ): Promise<{ key: string; noul: number }>;
  matchFields?(
    wanted: string[],
    labels: { key: string; label: string }[],
  ): Promise<Map<string, { key: string; noul: number }>>;
  selectBlocks?(page: Page, plan: Plan, query: string, blocks: { key: string; text: string }[]): Promise<Set<string>>;
  /** Parallel noul (0..1) scoring of independent items against a shared state. */
  scoreNoul?(
    state: Record<string, unknown>,
    items: { key: string; instructions: unknown }[],
    purpose?: string,
  ): Promise<Map<string, number>>;
  /** Locate a visual UI target in a JPEG viewport screenshot using Jev Vision `box` + `noul`. */
  locateBox?(jpegBase64: string, instruction: string, context?: Record<string, unknown>): Promise<VisualLocateResult>;
  /** Ask Jev Vision a boolean (`noul`) or classification (`choice`) question about a viewport screenshot. */
  askVisual?(jpegBase64: string, question: string, choices?: string[]): Promise<VisualQueryResult>;
  /** Parallel visual claim verification (`visual:...`) over a viewport screenshot. */
  verifyVisualClaims?(jpegBase64: string, claims: string[]): Promise<Map<string, VisualClaimVerdict>>;
  /** Optional cleanup hook (e.g. closing an HTTP/2 keep-alive agent). */
  close?(): Promise<void>;
}

/** One line of the page text: its text node's id (0 for a region heading) and what it says. */
export type TextLine = [number, string];

/** A file a page downloaded into the download directory; with `error`, one that could not be brought there. */
export interface Downloaded {
  name: string;
  bytes: number;
  error?: string;
}
