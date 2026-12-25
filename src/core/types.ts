/** Shared data shapes. Pages and actions are the plain objects produced by assets/snapshot/. */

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

/** An independent check of the final page. Only research tasks supply one; it never sees the agent's DONE. */
export interface Verdict {
  success: boolean | null;
  evidence: unknown;
}

/** What was left out of a request, as element counts only: never labels or page content. */
export interface DroppedBreakdown {
  /** in_view + offscreen is the number of elements left out */
  in_view: number;
  offscreen: number;
  /** Elements left out per operation they offered; one that offered several counts under each */
  by_operation: Record<string, number>;
  /** The pass that left them out: first the per-question choice limit, then the token budget */
  by_stage: { choice_limit: number; token_budget: number };
}

export interface ModelCall {
  provider: string;
  model: string;
  purpose: string; // "choose"
  latency_ms: number;
  input_tokens: number | null;
  output_tokens: number | null;
  /** Elements left out so the request fits Jev's limits, when any were */
  dropped_elements?: number;
  /** Counts of those elements, when any were left out */
  dropped_breakdown?: DroppedBreakdown;
  /** The lowered token budget the request was fitted to, after Jev refused one over its limit */
  token_budget?: number;
  /** What the request held, counts only: estimated tokens, characters, choices over all questions, and elements asked about */
  request?: { estimated_tokens: number; request_chars: number; choices: number; elements: number };
  /** The requests Jev refused over its limit before this one went through: what the refused request held */
  refused?: { estimated_tokens: number; request_chars: number; choices: number; elements: number; budget: number }[];
}

export function modelCall(
  provider: string,
  model: string,
  purpose: string,
  latency_ms: number,
  input_tokens: number | null = null,
  output_tokens: number | null = null,
): ModelCall {
  return { provider, model, purpose, latency_ms, input_tokens, output_tokens };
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
  /** Checklist items judged in the same request (`done_<id>` questions), when the plan asked. */
  itemVerdicts: Map<string, ClaimVerdict> | null = null;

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
  /** What the comparison found in this attempt. */
  compared?: { criterion: string; best: string | null; rounds: number; stopped: string; pages?: number } | null;
  /** What the collection found in this attempt. */
  collected?: {
    criterion: string;
    items: string[];
    matched: number;
    seen: number;
    rounds: number;
    stopped: string;
    pages?: number;
  } | null;
  /** URLs where a previous attempt replanned without navigating away, so viewport-first is skipped on the retry; never sent to Jev. */
  whole_urls?: string[];
  /** URLs where viewport-first already fell back to the whole page in this session, so later turns skip viewport-first; never sent to Jev. */
  missed_viewport_urls?: string[];
  /** Per-item scan continuation state (cursor and progress) for compare/collect scans that stopped short. */
  scan_resume?: Record<string, unknown>;
  /** Row texts from the last completed collect scan in this attempt, for cross-checking compare results. */
  collected_rows?: string[];
  /** The page and condition \`collected_rows\` were read for, so another condition can be judged without a rescan. */
  collected_from?: { url: string; height: number; actions: number; criterion: string; more: string | null };
  /** The host agent's checklist. With items, the attempt works toward them; without, toward the goal and steps. */
  items?: Item[];
  checklist?: ChecklistState;
  /** Set by the loop for one question: each item's mark, the item to advance, and the items Jev is asked to judge. */
  marks?: Record<string, "done" | "ready" | "waiting">;
  focus?: string | null;
  ask_done?: string[];
}

/**
 * One line of the host agent's checklist: what must become true, how it is seen to be true, and what must hold first.
 * Items have no order. `requires` is an AND of entries; an entry that is an array is an OR of the ids in it.
 */
export interface Item {
  id: string;
  /** What to achieve, in words. Never how. */
  what: string;
  /** A `check` expectation (`field:`, `url:`, `text:`, ...) or a sentence Jev judges against the page. */
  done_when: string;
  requires?: (string | string[])[];
  /** `condition` is true or not; compare / collect run a read-only list scan; read hands control to the host. */
  kind?: ItemKind;
  /** Arguments for compare / collect / read. */
  kind_args?: {
    criterion?: string;
    more?: string;
    mode?: string;
    query?: string;
    columns?: string[];
    /** Scan budgets for compare/collect items, clamped by the service (pages ≤50, scrolls ≤300). */
    max_pages?: number;
    max_scrolls?: number;
  };
  /** `human` is a [person] step; `host` is work outside the browser that the host agent does. Default `agent`. */
  actor?: ItemActor;
  /** `event` stays done once seen done; `state` is judged again on every page. Default `state`. */
  type?: "state" | "event";
}

export type ItemKind = "act" | "condition" | "compare" | "collect" | "read";
export type ItemActor = "agent" | "human" | "host";

/** What an attempt carries into the next one: items seen done that stay done. */
interface ChecklistState {
  done: string[];
}

/** What the host agent reads about the checklist when an attempt stops or every item is done. */
export interface ChecklistReport {
  done: string[];
  open: {
    id: string;
    what: string;
    mark: "ready" | "waiting";
    unmet: string[];
    kind: ItemKind;
    actor: ItemActor;
  }[];
  /** Why the attempt stopped short of every item done, when it did. */
  stop?: string;
  /** Suggestions only; the host agent decides whether to remove or edit an item. */
  exemption_suggestions?: ExemptionSuggestion[];
}

export interface ExemptionSuggestion {
  id: string;
  choice: "EXEMPT" | "REQUIRED" | "UNKNOWN";
  confidence: number;
}

export interface Value {
  label: string;
  value: string;
}

// biome-ignore lint/suspicious/noExplicitAny: history entries are logged as they are.
export type HistoryEntry = Record<string, any>;

export type ClaimVerdict = "MET" | "NOT_MET" | "UNKNOWN";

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
  choose(page: Page, plan: Plan, history: HistoryEntry[]): Promise<Decision>;
  /** Which checklist item to advance next, when more than one (or none) is ready. */
  pickItem?(page: Page, plan: Plan): Promise<{ id: string | null; confidence: number }>;
  /** Suggests which unfinished items may be unnecessary after the checklist hits a stop; the host decides. */
  suggestExemptions?(page: Page, plan: Plan, ids: string[]): Promise<ExemptionSuggestion[]>;
  /** Parallel self-verification of completion claims before DONE returns to Claude. */
  verifyClaims?(page: Page, plan: Plan, claims: string[]): Promise<Map<string, ClaimVerdict>>;
  /** The control that declines what the page asks for, asked before an ESCALATE reaches the host. */
  decline?(page: Page, plan: Plan, controls: { key: string; label: string }[]): Promise<{ key: string; noul: number }>;
  /** Parallel selection of text blocks relevant to a read-only query. */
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
