/**
 * Shared state machine and anti-infinite-loop guards for Stage 1 (GHA) and Stage 2 (Orca Bot) PR reviews.
 * Stores machine-readable state in a single updatable PR comment so both stages coordinate cleanly.
 */

import { maxRisk, type ReviewPerspective, type RiskLevel } from "./risk.ts";

export const MAX_REVIEW_ROUNDS = 2;
export const MAX_AUTOFIX_COMMITS = 2;
export const MAX_AUTOFIX_FILES = 5;
export const MAX_AUTOFIX_LINES = 80;

export const REVIEW_COMMENT_MARKER = "<!-- wiz-ai-review:comment -->";
export const STATE_MARKER_PREFIX = "<!-- wiz-ai-review:state ";
export const STATE_MARKER_SUFFIX = " -->";

export const LABEL_PAUSED = "ai-review:paused";
export const LABEL_DEEP_NEEDED = "ai-review:deep-needed";
export const LABEL_APPROVED = "ai-review:approved";
export const LABEL_NEEDS_HUMAN = "needs-human-review";
export const LABEL_GHA_FULL = "ai-review:gha";

export type Severity = "P0" | "P1" | "P2";
export type Confidence = "high" | "medium";

export interface ReviewFinding {
  fingerprint: string;
  severity: Severity;
  perspective: ReviewPerspective;
  file: string;
  line?: number;
  summary: string;
  failureScenario: string;
  confidence: Confidence;
  autofixable: boolean;
  stage: "stage1" | "stage2";
}

export interface ReviewState {
  version: 1;
  deterministicRisk: RiskLevel;
  stage1AiRisk?: RiskLevel;
  stage2AiRisk?: RiskLevel;
  stage1ReviewedSha?: string;
  stage2ReviewedSha?: string;
  reviewRound: number;
  autofixCommits: number;
  needsStage2: boolean;
  findings: ReviewFinding[];
  dismissedFingerprints: string[];
  verdict: "pending" | "approved" | "needs_human" | "cap_reached";
  updatedAt: string;
}

const FORBIDDEN_AUTOFIX_EXACT = new Set([
  "src/mcp/schemas.ts",
  "src/storage/auth.ts",
  "src/browser/request-guard.ts",
  "scripts/release.ts",
  "package.json",
  "package-lock.json",
  "vitest.config.ts",
  "tests/setup.ts",
  "AGENTS.md",
]);

const FORBIDDEN_AUTOFIX_PREFIXES = [
  "tests/golden/",
  ".github/workflows/",
  ".github/review/",
  "scripts/review/",
  ".githooks/",
];

export function createInitialState(deterministicRisk: RiskLevel = "low"): ReviewState {
  return {
    version: 1,
    deterministicRisk,
    reviewRound: 0,
    autofixCommits: 0,
    needsStage2: deterministicRisk !== "low",
    findings: [],
    dismissedFingerprints: [],
    verdict: "pending",
    updatedAt: new Date().toISOString(),
  };
}

export function isForbiddenAutofixPath(path: string): boolean {
  return FORBIDDEN_AUTOFIX_EXACT.has(path) || FORBIDDEN_AUTOFIX_PREFIXES.some((prefix) => path.startsWith(prefix));
}

export function isAutofixCommitMessage(message: string): boolean {
  // The subject only: a body may quote the tag, and a head taken for an autofix is not reviewed.
  const [subject = ""] = message.split("\n");
  return /\[ai-autofix\]/i.test(subject) || /^AI-Autofix:\s*true$/im.test(message);
}

/** GitHub's `author_association` of those who may dismiss a finding: anyone can comment on a public repository. */
const MAY_DISMISS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export function collectDismissedFingerprints(comments: { body: string; author_association?: string }[]): string[] {
  const dismissed = new Set<string>();
  for (const comment of comments) {
    if (comment.body.includes(REVIEW_COMMENT_MARKER) || !MAY_DISMISS.has(comment.author_association ?? "")) continue;
    for (const match of comment.body.matchAll(/\[wontfix\]\s+([a-zA-Z0-9_.:/-]+)/gi)) dismissed.add(match[1]);
  }
  return [...dismissed];
}

export function parseStateFromComment(body: string): ReviewState | null {
  const start = body.indexOf(STATE_MARKER_PREFIX);
  if (start === -1) return null;
  const jsonStart = start + STATE_MARKER_PREFIX.length;
  const end = body.indexOf(STATE_MARKER_SUFFIX, jsonStart);
  if (end === -1) return null;
  const raw = body.slice(jsonStart, end).trim();
  try {
    const parsed = JSON.parse(raw) as Partial<ReviewState>;
    if (parsed.version !== 1) return null;
    return {
      ...createInitialState(parsed.deterministicRisk ?? "low"),
      ...parsed,
      findings: Array.isArray(parsed.findings) ? parsed.findings : [],
      dismissedFingerprints: Array.isArray(parsed.dismissedFingerprints) ? parsed.dismissedFingerprints : [],
    };
  } catch {
    return null;
  }
}

export function serializeStateMarker(state: ReviewState): string {
  const safeJson = JSON.stringify(state).replaceAll("-->", "--\\u003e");
  return `${STATE_MARKER_PREFIX}${safeJson}${STATE_MARKER_SUFFIX}`;
}

export type Stage1GateResult =
  | { allow: true; mode: "low_complete" | "screen_for_stage2" | "gha_full"; reason: string }
  | { allow: false; mode: "skip"; reason: string };

/** Stage 1 may approve and auto-merge only what it read in full and found low risk. */
export function canFinishInStage1(review: {
  mode: Stage1GateResult["mode"];
  risk: RiskLevel;
  blockerCount: number;
  diffTruncated: boolean;
}): boolean {
  return (
    (review.mode === "low_complete" || review.mode === "gha_full") &&
    review.risk === "low" &&
    review.blockerCount === 0 &&
    !review.diffTruncated
  );
}

export function canStartStage1(
  state: ReviewState,
  headSha: string,
  labels: readonly string[],
  headCommitMessage: string,
): Stage1GateResult {
  if (labels.includes(LABEL_PAUSED)) {
    return { allow: false, mode: "skip", reason: `paused via ${LABEL_PAUSED} label` };
  }
  const forceGhaFull = labels.includes(LABEL_GHA_FULL);
  if (!forceGhaFull && isAutofixCommitMessage(headCommitMessage)) {
    return { allow: false, mode: "skip", reason: "head commit is an [ai-autofix] commit verified by Stage 2" };
  }
  if (!forceGhaFull && state.stage1ReviewedSha === headSha) {
    return { allow: false, mode: "skip", reason: `head ${headSha.slice(0, 7)} already reviewed by Stage 1` };
  }
  if (!forceGhaFull && state.reviewRound >= MAX_REVIEW_ROUNDS) {
    return { allow: false, mode: "skip", reason: `review round cap (${MAX_REVIEW_ROUNDS}) reached` };
  }
  if (forceGhaFull) {
    return { allow: true, mode: "gha_full", reason: `manual/offline full review requested via ${LABEL_GHA_FULL}` };
  }
  if (state.deterministicRisk === "low") {
    return { allow: true, mode: "low_complete", reason: "low-risk PR eligible for 24/7 Stage 1 completion" };
  }
  return { allow: true, mode: "screen_for_stage2", reason: "medium/high-risk PR screened before Stage 2 handoff" };
}

export type Stage2GateResult =
  { allow: true; mode: "full" | "verify_only"; reason: string } | { allow: false; mode: "skip"; reason: string };

export function canStartStage2(state: ReviewState, headSha: string, labels: readonly string[]): Stage2GateResult {
  if (labels.includes(LABEL_PAUSED)) {
    return { allow: false, mode: "skip", reason: `paused via ${LABEL_PAUSED} label` };
  }
  if (state.stage2ReviewedSha === headSha) {
    return { allow: false, mode: "skip", reason: `head ${headSha.slice(0, 7)} already reviewed by Stage 2` };
  }
  if (state.reviewRound >= MAX_REVIEW_ROUNDS) {
    return { allow: false, mode: "skip", reason: `review round cap (${MAX_REVIEW_ROUNDS}) reached; escalate to human` };
  }
  if (!state.needsStage2 && !labels.includes(LABEL_DEEP_NEEDED) && state.stage1ReviewedSha === headSha) {
    return { allow: false, mode: "skip", reason: "completed by Stage 1 without needing Stage 2" };
  }
  if (state.reviewRound === 0) {
    return { allow: true, mode: "full", reason: "Stage 2 Round 1 full 5-perspective review" };
  }
  return { allow: true, mode: "verify_only", reason: "Stage 2 Round 2 verification-only pass (no new P2/nits)" };
}

export function canApplyAutofix(
  state: ReviewState,
  targetFiles: readonly string[],
  changedLines: number,
  branchAutofixCount: number,
): { allow: boolean; reason: string } {
  const effectiveCount = Math.max(state.autofixCommits, branchAutofixCount);
  if (effectiveCount >= MAX_AUTOFIX_COMMITS) {
    return { allow: false, reason: `autofix commit cap (${MAX_AUTOFIX_COMMITS}) reached` };
  }
  if (targetFiles.length === 0) {
    return { allow: false, reason: "no target files for autofix" };
  }
  if (targetFiles.length > MAX_AUTOFIX_FILES) {
    return { allow: false, reason: `autofix touches ${targetFiles.length} files (max ${MAX_AUTOFIX_FILES})` };
  }
  if (changedLines > MAX_AUTOFIX_LINES) {
    return { allow: false, reason: `autofix changes ${changedLines} lines (max ${MAX_AUTOFIX_LINES})` };
  }
  const forbidden = targetFiles.filter(isForbiddenAutofixPath);
  if (forbidden.length > 0) {
    return { allow: false, reason: `forbidden autofix path(s): ${forbidden.join(", ")}` };
  }
  return { allow: true, reason: "within safe autofix bounds" };
}

export function deduplicateFindings(
  existing: readonly ReviewFinding[],
  incoming: readonly ReviewFinding[],
  dismissedFingerprints: readonly string[],
  mode: "full" | "verify_only" = "full",
): { active: ReviewFinding[]; newlyAdded: ReviewFinding[] } {
  const dismissed = new Set(dismissedFingerprints);
  const byKey = new Map<string, ReviewFinding>();

  for (const item of existing) {
    if (!dismissed.has(item.fingerprint)) byKey.set(item.fingerprint, item);
  }

  const newlyAdded: ReviewFinding[] = [];
  for (const item of incoming) {
    if (dismissed.has(item.fingerprint)) continue;
    // Verification-only Round 2 must never add brand-new P2 findings.
    if (mode === "verify_only" && item.severity === "P2" && !byKey.has(item.fingerprint)) continue;
    // Non-high-confidence findings cannot raise P0/P1 blockers.
    const normalized: ReviewFinding =
      (item.severity === "P0" || item.severity === "P1") && item.confidence !== "high"
        ? { ...item, severity: "P2", autofixable: false }
        : item;
    if (!byKey.has(normalized.fingerprint)) {
      newlyAdded.push(normalized);
    }
    byKey.set(normalized.fingerprint, normalized);
  }

  return { active: [...byKey.values()], newlyAdded };
}

export interface FinalVerdict {
  finalRisk: RiskLevel;
  needsHuman: boolean;
  autoMergeEligible: boolean;
  verdict: ReviewState["verdict"];
  reasons: string[];
}

export function computeFinalVerdict(input: {
  state: ReviewState;
  labels: readonly string[];
  isDraft: boolean;
  ciAllGreen: boolean;
  headShaMatchesReviewed: boolean;
}): FinalVerdict {
  const { state, labels, isDraft, ciAllGreen, headShaMatchesReviewed } = input;
  const finalRisk = maxRisk(state.deterministicRisk, state.stage1AiRisk, state.stage2AiRisk);
  const blockers = state.findings.filter(
    (f) => (f.severity === "P0" || f.severity === "P1") && !state.dismissedFingerprints.includes(f.fingerprint),
  );
  const reasons: string[] = [];

  if (isDraft) reasons.push("PR is Draft");
  if (labels.includes(LABEL_PAUSED)) reasons.push(`paused via ${LABEL_PAUSED}`);
  if (labels.includes("do-not-merge")) reasons.push("blocked by do-not-merge label");
  if (finalRisk !== "low") reasons.push(`final risk is ${finalRisk} (human review required for medium/high)`);
  if (blockers.length > 0) reasons.push(`${blockers.length} unresolved P0/P1 finding(s)`);
  if (!headShaMatchesReviewed) reasons.push("latest commit has not been reviewed yet");
  if (!ciAllGreen) reasons.push("CI checks have not all passed");

  const capReached = state.reviewRound >= MAX_REVIEW_ROUNDS && blockers.length > 0;
  if (capReached) reasons.push(`review round cap (${MAX_REVIEW_ROUNDS}) reached with open blockers`);

  const autoMergeEligible =
    !isDraft &&
    !labels.includes(LABEL_PAUSED) &&
    !labels.includes("do-not-merge") &&
    finalRisk === "low" &&
    blockers.length === 0 &&
    headShaMatchesReviewed &&
    ciAllGreen;

  const needsHuman = finalRisk !== "low" || blockers.length > 0 || capReached;
  const verdict: ReviewState["verdict"] = capReached
    ? "cap_reached"
    : autoMergeEligible || (finalRisk === "low" && blockers.length === 0 && headShaMatchesReviewed)
      ? "approved"
      : needsHuman
        ? "needs_human"
        : "pending";

  return { finalRisk, needsHuman, autoMergeEligible, verdict, reasons };
}

export function renderReviewComment(params: {
  state: ReviewState;
  deterministicReasons: readonly string[];
  perspectives: readonly ReviewPerspective[];
  stage1Summary?: string;
  stage2Summary?: string;
  verdictSummary?: string;
}): string {
  const { state, deterministicReasons, perspectives, stage1Summary, stage2Summary, verdictSummary } = params;
  const finalRisk = maxRisk(state.deterministicRisk, state.stage1AiRisk, state.stage2AiRisk);
  const findingLines =
    state.findings.length === 0
      ? ["- ブロッカー指摘はありません。"]
      : state.findings.map(
          (f) =>
            `- **[${f.severity}]** \`${f.perspective}\` \`${f.file}${f.line ? `:${f.line}` : ""}\` (${f.stage}, confidence: ${f.confidence}): ${f.summary} — _壊れる根拠_: ${f.failureScenario} (\`${f.fingerprint}\`)`,
        );

  return [
    REVIEW_COMMENT_MARKER,
    "## AI Review & Quality Gate Summary",
    "",
    "| Item | Value |",
    "| --- | --- |",
    `| Deterministic Risk | \`${state.deterministicRisk}\` |`,
    `| Final Risk | \`${finalRisk}\` |`,
    `| Verdict | \`${state.verdict}\` |`,
    `| Review Round | ${state.reviewRound} / ${MAX_REVIEW_ROUNDS} |`,
    `| Auto-Fix Commits | ${state.autofixCommits} / ${MAX_AUTOFIX_COMMITS} |`,
    `| Perspectives | ${perspectives.map((p) => `\`${p}\``).join(", ")} |`,
    `| Stage 1 SHA | ${state.stage1ReviewedSha ? `\`${state.stage1ReviewedSha.slice(0, 7)}\`` : "-"} |`,
    `| Stage 2 SHA | ${state.stage2ReviewedSha ? `\`${state.stage2ReviewedSha.slice(0, 7)}\`` : "-"} |`,
    "",
    "### Deterministic Risk Signals",
    ...deterministicReasons.map((r) => `- ${r}`),
    "",
    ...(stage1Summary ? ["### Stage 1: Fast Screening (GitHub Actions)", stage1Summary, ""] : []),
    ...(stage2Summary ? ["### Stage 2: Deep Review & Auto-Fix (Orca Bot)", stage2Summary, ""] : []),
    "### Active Findings",
    ...findingLines,
    "",
    ...(verdictSummary ? ["### Verdict", verdictSummary, ""] : []),
    "> Stop AI review at any time by adding the `ai-review:paused` label. Dismiss an individual finding by replying with `[wontfix] <fingerprint>`.",
    "",
    serializeStateMarker(state),
  ].join("\n");
}
