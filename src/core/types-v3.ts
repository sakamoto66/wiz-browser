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
  /** True if this element appeared right after the previous action (e.g. HOVER submenu). */
  newlyRevealed?: boolean;
  /** Consecutive failures for this sig in the current page state. */
  failCount?: number;
  /** True if FILL previously reverted on blur for this field label. */
  revertedOnBlur?: boolean;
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

export interface LastActionDiff {
  urlChanged: boolean;
  titleChanged: boolean;
  pageChanged: boolean;
  tabsDelta: number;
  newlyAppearedSigs: string[];
  disappearedSigs: string[];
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
  numericTarget?: NumericTargetFact;
  dateFacts?: DateFact[];
  documentBottomExcerpt?: string;
  signInBlockedUrls?: string[];
  lastActionDiff?: LastActionDiff;
  recoveryHint?: string | null;
  strategicReplan?: HelperReplanAdvice | null;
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

export interface HelperSynthesisInput {
  goal: string;
  fields: {
    label: string;
    role?: string;
    placeholder?: string;
    pattern?: string;
    currentValue?: string;
    context?: string;
  }[];
  pageSnippet: string;
  existingValues: { label: string; value: string }[];
  facts?: StepFacts;
}

export interface HelperStallInput {
  goal: string;
  url: string;
  title: string;
  pageSnippet: string;
  recentHistory: Record<string, unknown>[];
  availableControls: string[];
  facts?: StepFacts;
}

export interface HelperReplanInput {
  goal: string;
  url: string;
  title: string;
  history: Record<string, unknown>[];
  pageSnippet: string;
  availableControls: string[];
  evidenceUrls: string[];
  facts?: StepFacts;
}

export interface HelperReplanAdvice {
  diagnosis: string;
  next_strategy: string;
  recommended_zone: ZoneKind | null;
  already_has_answer: boolean;
}

export interface HelperExtractInput {
  goal: string;
  asksForObjectKeys: boolean;
  collectedEvidence: { url: string; title: string; text: string }[];
}

export interface HelperExtractResult {
  status: "SUCCESS" | "NOT_FOUND_ERROR";
  retrieved_data: unknown[];
}

export type HelperAnswerStatus = "success" | "not_found" | "not_allowed" | "failed";

/** What the helper LLM sees when it stands in for the host after a stop (`hostless`). */
export interface HelperStepInput {
  /** The user's own goal, the same on every turn. */
  goal: string;
  stop: { status: string; why?: string; fields?: unknown };
  page: { url: string; title: string; text: string; elements: string[] };
  /** The whole page, when the last turn asked to read it. */
  read?: { text: string; elements: string[]; links: string[] };
  /** What happened since the last reply: the steps run, or why one was not. */
  happened: string[];
  attempts_left: number;
  /** A guard was reached: no more steps or reads, the helper must answer now. */
  finish_only: boolean;
}

export type HelperStep =
  | { action: "do"; goal?: string; values?: Record<string, string>; url?: string; restart?: boolean }
  | { action: "read" }
  | { action: "finish"; status: HelperAnswerStatus; data: unknown[]; summary: string };

/** One earlier exchange of the same call; the helper keeps them all, as a host keeps its conversation. */
export interface HelperTurn {
  sent: HelperStepInput;
  reply: HelperStep;
}

export interface HelperPolicy {
  readonly name: string;
  calls: ModelCall[];
  config(): Record<string, unknown>;
  synthesizeValues(input: HelperSynthesisInput): Promise<Record<string, string>>;
  diagnoseStall(input: HelperStallInput): Promise<string | null>;
  replanMidRun(input: HelperReplanInput): Promise<HelperReplanAdvice>;
  extractStructured(input: HelperExtractInput): Promise<HelperExtractResult>;
  /** Without it, a `hostless` call ends at the loop's first stop. */
  nextStep?(input: HelperStepInput, earlier: readonly HelperTurn[]): Promise<HelperStep>;
  close?(): Promise<void>;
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
      mode: "lowest_price" | "collect" | "reviews" | "orders";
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
      type: "helper";
      attempt: number;
      step: number;
      op: "synthesize_values" | "diagnose_stall" | "replan_mid_run" | "extract_structured" | "next_step";
      model: string;
      latency_ms: number;
      ok: boolean;
    };
