/** Frozen v3.0 architecture types. Zero imports from other src/ files to prevent circular dependencies. */

export interface ModelCall {
  provider: string;
  model: string;
  purpose: string;
  latency_ms: number;
  input_tokens: number | null;
  output_tokens: number | null;
  /** Elements left out so the request fits Jev's limits, when any were */
  dropped_elements?: number;
  /** Counts of those elements, when any were left out */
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

export type ZoneKind =
  | "HEADER_SEARCH"
  | "CATEGORY_MENU"
  | "SIDEBAR_FILTERS"
  | "TOOLBAR_SORT"
  | "ACCOUNT_ORDERS"
  | "FORMS_INPUTS"
  | "PAGINATION_TABS"
  | "MAIN_CONTENT"
  | "FOOTER";

export interface ActionCandidate {
  /** Short key assigned for Jev perception, e.g. "A1".."A34". */
  key: string;
  /** Deterministic action signature: `${kind}:${label || id}`. */
  sig: string;
  /** Semantic UI zone classified by Layer 1. */
  zone: ZoneKind;
  /** Underlying observed Action object from snapshot. */
  raw: Record<string, unknown>;
  /** Compact one-line summary for Jev state/questions. */
  summary: string;
  /** `summary` without the row, form and link observations: what the code's word checks read. */
  judgeText?: string;
  /** True if this element appeared right after the previous action (e.g. HOVER submenu). */
  newlyRevealed?: boolean;
  /** Consecutive failures for this sig in the current page state. */
  failCount?: number;
  /** True if FILL previously reverted on blur for this field label. */
  revertedOnBlur?: boolean;
  /** 1-based document-order position among controls sharing (kind, role, label) with disambiguating context. */
  dupIndex?: number;
}

export interface NumericTargetFact {
  kind: "quantity";
  current: number;
  target: number;
  delta: number;
  targetReached: boolean;
  direction?: "up" | "down" | "exact";
}

export interface DateFact {
  fieldLabel: string;
  placeholder?: string;
  pattern?: string;
  parsedCurrentIso?: string | null;
  targetIso?: string | null;
  formattedTarget?: string | null;
  diffDays?: number | null;
  matchesGoal?: boolean;
}

export interface ScrollRegionFact {
  id: string;
  remainingBelowPx: number;
  atBottom: boolean;
}

export interface BlurRevertRecord {
  label: string;
  typed: string;
  revertedTo: string;
  step: number;
}

/** A fill the page rewrote to a third value on blur: the field shows `shown`, not what was typed. */
export interface CorrectedFillFact {
  label: string;
  typed: string;
  shown: string;
  kind: "number" | "date" | "text";
}

export interface LastActionDiff {
  urlChanged: boolean;
  titleChanged: boolean;
  pageChanged: boolean;
  tabsDelta: number;
  newlyAppearedSigs: string[];
  disappearedSigs: string[];
}

export interface PendingSelectFact {
  field: string;
  currentValue: string;
  options: string[];
  sigs: string[];
}

export interface StepFacts {
  activeDialog: boolean;
  signInGate: boolean;
  unseenCanvases: number;
  unseenFrames: number;
  tabsCount: number;
  offscreenBelowPx: number;
  disabledSubmitWithScroll: boolean;
  scrollRegions: ScrollRegionFact[];
  unsubmittedSearch: boolean;
  revertedOnBlurFields: string[];
  /** Fields a fill left holding a different value than the one typed (page clamped, picked or normalized it). */
  correctedFills?: CorrectedFillFact[];
  numericTarget?: NumericTargetFact;
  dateFacts?: DateFact[];
  pendingSelects?: PendingSelectFact[];
  documentBottomExcerpt?: string;
  signInBlockedUrls?: string[];
  lastActionDiff?: LastActionDiff;
  allSectionPagesScanned?: boolean;
  needsReviewsTab?: boolean;
  needsAscendingToggle?: boolean;
  /** Approved SiteProfile / Playbook / SiteMemory facts injected at session start or URL change. */
  serviceFacts?: string[];
  /** Controls the goal asks to press a number of times, and the presses sent so far. */
  askedPresses?: { control: string; asked: number; pressed: number }[];
}

export interface PerceptionRequest {
  goal: string;
  page: Record<string, unknown>;
  facts: StepFacts;
  candidates: ActionCandidate[];
  history: Record<string, unknown>[];
  values: { label: string; value: string }[];
  files?: { label: string; value: string }[];
  goalAllowsDestructive: boolean;
  doNotSubmit?: boolean;
  notes?: string[];
  instructions?: string[];
}

export interface PerceptionResult {
  /** 0..1 noul probability that the current page already satisfies the goal. */
  goalDone: number;
  /** 0..1 noul probability that a blocking dialog/warning is present. */
  hasBlocker: number;
  /** Candidate key -> 0..4 Jev score. */
  scores: Map<string, number>;
  /** Candidate key -> 0..1 destructive / unrequested submit risk. */
  destructive: Map<string, number>;
  /** Selected value text when `fill_value` (`choice`) was asked, else null. */
  fillValue: string | null;
  /** Selected file path when `upload_file` (`choice`) was asked, else null. */
  uploadFile?: string | null;
  confidence: number;
}

type ArbiterKind = "done" | "act" | "vision_fallback" | "decline" | "needs_value" | "stuck";

export interface ArbiterDecision {
  kind: ArbiterKind;
  candidate?: ActionCandidate;
  score: number;
  margin: number;
  text?: string | null;
  reason: string;
  rankedPreview?: { key: string; score: number }[];
  riskTier?: 0 | 1 | 2;
  needsCommitCheck?: boolean;
  competingCommits?: string[];
  needsExternalCheck?: boolean;
}

export interface FastPathResult {
  handled: boolean;
  rule?: string;
  outcome?: string;
  detail?: string;
  action?: Record<string, unknown>;
  text?: string | null;
  historyLabel?: string;
  pageChanged?: boolean;
  /** When true, caller must re-observe immediately without invoking Layer 2. */
  reobserve?: boolean;
}

/** Why a list was not read to its end. `complete: false` always carries at least one. */
export type CoverageReason =
  | "row_limit"
  | "page_limit"
  | "scroll_limit"
  | "time_limit"
  | "read_only"
  | "next_unresponsive"
  | "pager_unrecognized"
  | "row_unreadable"
  | "detail_failed"
  | "total_mismatch"
  | "read_failed"
  | "not_from_start";

/** How much of a list was read, and why the rest was not. */
export interface Coverage {
  complete: boolean;
  /** Empty exactly when `complete` is true. */
  reasons: CoverageReason[];
  pages: number;
  rows: number;
  /** A total the page itself states for this list, such as 「全48件」or "48 results". */
  stated_total?: number;
  unreadable_rows?: number;
  featured_rows?: number;
  failed_details?: { url: string; reason: string }[];
}

/** A Coverage kept on the plan for its URL and goal, with controls that never responded. */
export interface SavedCoverage {
  url: string;
  goal: string;
  /** The purpose needs every row (lowest-price choice, collect, best-of drilldown). */
  requires_all?: boolean;
  coverage: Coverage;
  unresponsive_controls?: string[];
}

export interface ScannedListSummary {
  complete: boolean;
  pages: number;
  count: number;
  items: string[];
  truncated?: boolean;
  reasons: CoverageReason[];
  featured_rows: number;
  failed_details: { url: string; reason: string }[];
}

export type CheckVerdict = "PASS" | "FAIL" | "INCONCLUSIVE";

export interface CheckItemRecord {
  check: string;
  verdict: CheckVerdict;
  evidence: string;
  reason?: string;
  step_id?: string;
  step_index?: number;
  phase_index?: number;
  deterministic?: boolean;
  model?: string;
  previous?: CheckVerdict;
  regression?: "NEW FAIL" | "STILL FAILING" | "RECOVERED" | "PASS" | "INCONCLUSIVE" | "CHANGED";
}

export interface StopRule {
  id?: string;
  when: string[];
  reason?: string;
  on_inconclusive?: "continue" | "stop";
}

export interface StoppedByInfo {
  source: "stop_if" | "step_stop";
  rule_id?: string;
  step_id?: string;
  step_index?: number;
  reason: string;
  matched: CheckItemRecord[];
}

export type RunLogEntry =
  | {
      type: "zone_route";
      attempt: number;
      step: number;
      total_usable: number;
      selected: number;
      routed: boolean;
      top_zones: string[];
    }
  | {
      type: "perceive";
      attempt: number;
      step: number;
      goal_done: number;
      has_blocker: number;
      candidates: number;
      top_key: string | null;
      top_score: number;
      margin: number;
    }
  | {
      type: "fast_path";
      attempt: number;
      step: number;
      rule: string;
      outcome?: string;
    }
  | {
      type: "auto_scan";
      attempt: number;
      step: number;
      mode: "lowest_price" | "collect" | "read_list" | "reviews" | "orders";
      rows: number;
      pages: number;
      scrolls: number;
      matched?: number;
    }
  | {
      type: "blur_revert";
      attempt: number;
      step: number;
      label: string;
      reverted_to: string;
    }
  | {
      type: "fill_corrected";
      attempt: number;
      step: number;
      label: string;
      typed: string;
      shown: string;
    };
