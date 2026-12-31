/**
 * Shared state for the GitHub Actions PR review (see docs/design/ai-review.md).
 * State lives in a single updatable PR comment; only comments authored by
 * `github-actions[bot]` are trusted as state, so a third party cannot spoof it
 * by posting the marker first on this public repository.
 */

import { maxRisk, type ReviewPerspective, type RiskLevel } from "./risk.ts";

export const MAX_REVIEW_ROUNDS = 2;
/** Consecutive all-failed rounds (not counted as review rounds) before handing off to a human. */
export const MAX_CONSECUTIVE_ALL_FAILED = 3;
// Legacy two-stage bounds, kept while the old pi-review workflow bridges until
// the AI_REVIEW_MODE=live flip PR removes it together with these helpers.
export const MAX_AUTOFIX_COMMITS = 2;
export const MAX_AUTOFIX_FILES = 5;
export const MAX_AUTOFIX_LINES = 80;

export const REVIEW_COMMENT_MARKER = "<!-- wiz-ai-review:comment -->";
export const STATE_MARKER_PREFIX = "<!-- wiz-ai-review:state ";
export const STATE_MARKER_SUFFIX = " -->";

export const LABEL_PAUSED = "ai-review:paused";
export const LABEL_DEEP_NEEDED = "ai-review:deep-needed";
export const LABEL_APPROVED = "ai-review:approved";
export const LABEL_GHA_FULL = "ai-review:gha";
export const LABEL_DO_NOT_MERGE = "do-not-merge";
/** Bot-managed output label: the review is waiting on a human. Its presence alone never blocks auto-merge. */
export const LABEL_NEEDS_HUMAN = "needs-human-review";

export const BOT_LOGIN = "github-actions[bot]";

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
  stage: "ai" | "stage1" | "stage2";
  /** Patch hash of the file when this was last reported; the same patch cannot have fixed it. */
  patchHash?: string;
}

export interface ReviewState {
  version: 1;
  deterministicRisk: RiskLevel;
  aiRisk?: RiskLevel;
  /** Per-file AI risk from the last chunk that read the file; survives re-runs of the same head. */
  aiRiskByFile: Record<string, RiskLevel>;
  reviewedSha?: string;
  reviewRound: number;
  consecutiveAllFailed: number;
  /** Cumulative coverage: changed-file path -> patch hash last reviewed `ok`. */
  coverage: Record<string, string>;
  findings: ReviewFinding[];
  /**
   * P0/P1 findings dropped while reading a file at a specific patch hash
   * (invalid chunks). Keyed by file+patchHash so a later commit that adds
   * other files does not clear it, and a clean re-read of the same content
   * cannot forget it; only a patch change to that file clears the record.
   */
  droppedBlockersByFile: Record<string, { patchHash: string; count: number }>;
  /**
   * Findings beyond the persisted cap, kept as a count only. While this is
   * positive the PR is fixed to human review: the unlisted findings cannot
   * be wontfixed individually, so auto-merge never re-enables by itself.
   */
  overflowFindingCount?: number;
  dismissedFingerprints: string[];
  verdict: "pending" | "approved" | "needs_human" | "cap_reached";
  updatedAt: string;
  // Legacy two-stage fields (bridge until the old workflow is removed).
  stage1AiRisk?: RiskLevel;
  stage2AiRisk?: RiskLevel;
  stage1ReviewedSha?: string;
  stage2ReviewedSha?: string;
  needsStage2: boolean;
  autofixCommits: number;
  /** This bot's auto-merge may still be on; kept until a disable succeeds. */
  autoMergeArmed?: boolean;
}

/**
 * Legacy guards from the removed AI-autofix flow, kept because the audit
 * regression tests pin their behaviour (see tests/consistency-fixes-2/3).
 * The current review never writes code, so nothing calls them in production.
 */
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

export function isForbiddenAutofixPath(path: string): boolean {
  return FORBIDDEN_AUTOFIX_EXACT.has(path) || FORBIDDEN_AUTOFIX_PREFIXES.some((prefix) => path.startsWith(prefix));
}

export function isAutofixCommitMessage(message: string): boolean {
  // The subject only: a body may quote the tag, and such a head is not reviewed as a normal change.
  const [subject = ""] = message.split("\n");
  return /\[ai-autofix\]/i.test(subject) || /^AI-Autofix:\s*true$/im.test(message);
}

export function createInitialState(deterministicRisk: RiskLevel = "low"): ReviewState {
  return {
    version: 1,
    deterministicRisk,
    aiRiskByFile: {},
    droppedBlockersByFile: {},
    overflowFindingCount: 0,
    reviewRound: 0,
    consecutiveAllFailed: 0,
    coverage: {},
    findings: [],
    dismissedFingerprints: [],
    verdict: "pending",
    needsStage2: deterministicRisk !== "low",
    autofixCommits: 0,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * GitHub's `author_association` of those who may dismiss a finding: anyone can
 * comment on a public repository. COLLABORATOR is excluded on purpose: a
 * read-only collaborator can carry that association and must not be able to
 * dismiss a P0/P1 into an auto-merge.
 */
const MAY_DISMISS = new Set(["OWNER", "MEMBER"]);

export function collectDismissedFingerprints(comments: { body: string; author_association?: string }[]): string[] {
  const dismissed = new Set<string>();
  for (const comment of comments) {
    if (comment.body.includes(REVIEW_COMMENT_MARKER) || !MAY_DISMISS.has(comment.author_association ?? "")) continue;
    // Paths may be Japanese; trailing punctuation of the sentence is not part of the fingerprint.
    for (const match of comment.body.matchAll(/\[wontfix\]\s+`?([^\s`、。，：！？…（）「」]+)/gi)) {
      dismissed.add(match[1].replace(/[),.;:!?]+$/, ""));
    }
  }
  return [...dismissed];
}

export interface StateComment {
  id: number;
  body: string;
  user?: { login?: string } | null;
}

/**
 * The trusted state comment: carries the marker AND was posted by the bot.
 * A third party can post the marker first on a public repo; such a comment is never state.
 */
export function findBotStateComment<T extends StateComment>(comments: readonly T[]): T | null {
  return comments.find((c) => c.body.includes(REVIEW_COMMENT_MARKER) && c.user?.login === BOT_LOGIN) ?? null;
}

/**
 * The legacy two-stage reviewer's comment. Its Stage 2 bot runs on the owner's machine and may have
 * created the comment itself, so the owner's comment is read when the Actions bot posted none.
 * Reading only: the workflow token cannot edit another author's comment.
 */
export function findLegacyStateComment<T extends StateComment & { author_association?: string }>(
  comments: readonly T[],
): T | null {
  return (
    findBotStateComment(comments) ??
    comments.find((c) => c.body.includes(REVIEW_COMMENT_MARKER) && c.author_association === "OWNER") ??
    null
  );
}

function normalizeFinding(raw: ReviewFinding): ReviewFinding {
  // Comments written by the previous two-stage reviewer carry stage1/stage2 stages.
  return { ...raw, stage: "ai" };
}

export function parseStateFromComment(body: string): ReviewState | null {
  // The real marker is appended last. Scan from the end and take the first
  // marker that actually parses: finding text quoting a marker (unescaped in
  // the display, or JSON-escaped inside the real marker) must not hijack it.
  let start = body.lastIndexOf(STATE_MARKER_PREFIX);
  while (start !== -1) {
    const candidateStart = start + STATE_MARKER_PREFIX.length;
    const candidateEnd = body.indexOf(STATE_MARKER_SUFFIX, candidateStart);
    if (candidateEnd !== -1) {
      try {
        const candidate = JSON.parse(body.slice(candidateStart, candidateEnd).trim()) as Partial<ReviewState>;
        if (candidate.version === 1) break;
      } catch {
        // Not a real marker; keep scanning left.
      }
    }
    start = start > 0 ? body.lastIndexOf(STATE_MARKER_PREFIX, start - 1) : -1;
  }
  if (start === -1) return null;
  const jsonStart = start + STATE_MARKER_PREFIX.length;
  const end = body.indexOf(STATE_MARKER_SUFFIX, jsonStart);
  if (end === -1) return null;
  const raw = body.slice(jsonStart, end).trim();
  try {
    const parsed = JSON.parse(raw) as Partial<ReviewState>;
    if (parsed.version !== 1) return null;
    const coverage: Record<string, string> = {};
    if (parsed.coverage && typeof parsed.coverage === "object") {
      for (const [path, hash] of Object.entries(parsed.coverage)) {
        if (typeof hash === "string" && hash) coverage[path] = hash;
      }
    }
    const aiRisk =
      parsed.aiRisk === "low" || parsed.aiRisk === "medium" || parsed.aiRisk === "high" ? parsed.aiRisk : undefined;
    const aiRiskByFile: Record<string, RiskLevel> = {};
    if (parsed.aiRiskByFile && typeof parsed.aiRiskByFile === "object") {
      for (const [path, level] of Object.entries(parsed.aiRiskByFile)) {
        if (level === "low" || level === "medium" || level === "high") aiRiskByFile[path] = level;
      }
    }
    const droppedBlockersByFile: Record<string, { patchHash: string; count: number }> = {};
    if (parsed.droppedBlockersByFile && typeof parsed.droppedBlockersByFile === "object") {
      for (const [path, rec] of Object.entries(parsed.droppedBlockersByFile)) {
        if (
          rec &&
          typeof rec === "object" &&
          typeof rec.patchHash === "string" &&
          rec.patchHash &&
          typeof rec.count === "number" &&
          rec.count > 0
        ) {
          droppedBlockersByFile[path] = { patchHash: rec.patchHash, count: Math.floor(rec.count) };
        }
      }
    }
    return {
      ...createInitialState(parsed.deterministicRisk ?? "low"),
      ...parsed,
      aiRisk,
      aiRiskByFile,
      droppedBlockersByFile,
      overflowFindingCount:
        typeof parsed.overflowFindingCount === "number" && parsed.overflowFindingCount > 0
          ? Math.floor(parsed.overflowFindingCount)
          : 0,
      autofixCommits:
        typeof parsed.autofixCommits === "number" && parsed.autofixCommits >= 0 ? Math.floor(parsed.autofixCommits) : 0,
      reviewRound:
        typeof parsed.reviewRound === "number" && parsed.reviewRound >= 0 ? Math.floor(parsed.reviewRound) : 0,
      consecutiveAllFailed:
        typeof parsed.consecutiveAllFailed === "number" && parsed.consecutiveAllFailed >= 0
          ? Math.floor(parsed.consecutiveAllFailed)
          : 0,
      coverage,
      findings: Array.isArray(parsed.findings) ? parsed.findings.map(normalizeFinding) : [],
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

// --- Legacy two-stage gates (bridge until pi-review is removed at the live flip) ---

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
    // Verification-only pass must never add brand-new P2 findings.
    if (mode === "verify_only" && item.severity === "P2" && !byKey.has(item.fingerprint)) continue;
    // Non-high-confidence findings cannot raise P0/P1 blockers.
    const normalized: ReviewFinding =
      (item.severity === "P0" || item.severity === "P1") && item.confidence !== "high"
        ? { ...item, severity: "P2", autofixable: false }
        : item;
    const existing = byKey.get(normalized.fingerprint);
    if (!existing) {
      newlyAdded.push(normalized);
      byKey.set(normalized.fingerprint, normalized);
    } else {
      // Fingerprint collision: the heavier severity wins, never the later one.
      const rank = (s: Severity) => (s === "P0" ? 0 : s === "P1" ? 1 : 2);
      if (rank(normalized.severity) < rank(existing.severity)) {
        byKey.set(normalized.fingerprint, normalized);
      }
    }
  }

  return { active: [...byKey.values()], newlyAdded };
}

/** GitHub rejects issue comments longer than 65,536 characters. */
export const MAX_COMMENT_CHARS = 65_536;

/** Findings persisted in the state marker; the rest is kept as an overflow count only. */
export const MAX_PERSISTED_FINDINGS = 120;

function truncateText(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, Math.max(0, maxChars - 1))}…` : text;
}

/** Model-derived text must never be able to forge an HTML comment marker in the body. */
function neutralizeCommentText(text: string): string {
  return text.replaceAll("<!--", "&lt;!--");
}

/**
 * Last-resort state for the embedded marker: keep every blocker's identity
 * (fingerprint/severity/file) but shrink finding text, then drop P2s, so the
 * marker itself fits the comment limit. Only used when the full states and
 * the compact display still do not fit.
 */
function fitStateForComment(state: ReviewState): ReviewState {
  const fits = (candidate: ReviewState) => serializeStateMarker(candidate).length <= 50_000;
  let fitted: ReviewState = {
    ...state,
    findings: state.findings.map((f) => ({
      ...f,
      summary: truncateText(f.summary, 120),
      failureScenario: truncateText(f.failureScenario, 180),
    })),
  };
  if (fits(fitted)) return fitted;
  fitted = { ...fitted, findings: fitted.findings.filter((f) => f.severity !== "P2") };
  if (fits(fitted)) return fitted;
  // Beyond the persisted cap, keep only the count: the marker must fit, and
  // the overflow finding count fixes the PR to human review.
  {
    const ordered = [
      ...fitted.findings.filter((f) => f.severity !== "P2"),
      ...fitted.findings.filter((f) => f.severity === "P2"),
    ];
    const overflow = Math.max(0, ordered.length - MAX_PERSISTED_FINDINGS);
    if (overflow > 0) {
      fitted = {
        ...fitted,
        findings: ordered.slice(0, MAX_PERSISTED_FINDINGS),
        overflowFindingCount: (fitted.overflowFindingCount ?? 0) + overflow,
      };
      if (fits(fitted)) return fitted;
    }
  }
  fitted = {
    ...fitted,
    findings: fitted.findings.map((f) => ({ ...f, summary: "…", failureScenario: "…" })),
    dismissedFingerprints: fitted.dismissedFingerprints.slice(-100),
  };
  if (fits(fitted)) return fitted;
  // Only what is safe to lose: "low" AI risk changes nothing, and lost coverage only means a re-read.
  // Dropped-blocker records and higher AI risk gate auto-merge and are kept whole.
  fitted = {
    ...fitted,
    aiRiskByFile: Object.fromEntries(Object.entries(fitted.aiRiskByFile).filter(([, level]) => level !== "low")),
  };
  const coverage = Object.entries(fitted.coverage);
  for (let keep = coverage.length; ; keep = Math.floor(keep / 2)) {
    const candidate = { ...fitted, coverage: Object.fromEntries(coverage.slice(0, keep)) };
    if (keep === 0 || fits(candidate)) return candidate;
  }
}

export function renderReviewComment(params: {
  state: ReviewState;
  deterministicReasons: readonly string[];
  perspectives: readonly ReviewPerspective[];
  summary?: string;
  verdictSummary?: string;
  uncovered?: readonly string[];
  // Legacy two-stage sections (bridge until pi-review is removed).
  stage1Summary?: string;
  stage2Summary?: string;
}): string {
  const { state, deterministicReasons, perspectives, verdictSummary, uncovered } = params;
  const summary = params.summary ?? params.stage1Summary;
  const finalRisk = maxRisk(state.deterministicRisk, state.aiRisk, state.stage1AiRisk, state.stage2AiRisk);
  const buildBody = (
    markerState: ReviewState,
    limits: {
      maxFindings: number;
      summaryChars: number;
      failureChars: number;
      maxReasons: number;
      reasonChars: number;
      maxUncovered: number;
      extraChars: number;
    },
  ) => {
    const shownFindings = state.findings.slice(0, limits.maxFindings);
    const findingLines =
      state.findings.length === 0
        ? ["- ブロッカー指摘はありません。"]
        : [
            ...shownFindings.map(
              (f) =>
                `- **[${f.severity}]** \`${f.perspective}\` \`${neutralizeCommentText(f.file)}${f.line ? `:${f.line}` : ""}\` (confidence: ${f.confidence}): ${truncateText(neutralizeCommentText(f.summary), limits.summaryChars)} — _壊れる根拠_: ${truncateText(neutralizeCommentText(f.failureScenario), limits.failureChars)} (\`${neutralizeCommentText(f.fingerprint)}\`)`,
            ),
            ...(state.findings.length > shownFindings.length
              ? [`- …他 ${state.findings.length - shownFindings.length} 件（状態JSONに保持）`]
              : []),
            ...((state.overflowFindingCount ?? 0) > 0
              ? [
                  `- …上限を超えた指摘が他 ${state.overflowFindingCount} 件あります（件数のみ保持。自動マージは行わず人レビューに固定します）`,
                ]
              : []),
          ];
    return [
      REVIEW_COMMENT_MARKER,
      "## AI Review & Quality Gate Summary",
      "",
      "| Item | Value |",
      "| --- | --- |",
      `| Deterministic Risk | \`${state.deterministicRisk}\` |`,
      `| AI Risk | \`${state.aiRisk ?? "-"}\` |`,
      `| Final Risk | \`${finalRisk}\` |`,
      `| Verdict | \`${state.verdict}\` |`,
      `| Review Round | ${state.reviewRound} / ${MAX_REVIEW_ROUNDS} |`,
      `| Perspectives | ${perspectives.map((p) => `\`${p}\``).join(", ")} |`,
      `| Reviewed SHA | ${state.reviewedSha ? `\`${state.reviewedSha.slice(0, 7)}\`` : "-"} |`,
      ...(state.stage1ReviewedSha ? [`| Stage 1 SHA | \`${state.stage1ReviewedSha.slice(0, 7)}\` |`] : []),
      ...(state.stage2ReviewedSha ? [`| Stage 2 SHA | \`${state.stage2ReviewedSha.slice(0, 7)}\` |`] : []),
      `| Covered Files | ${Object.keys(state.coverage).length} |`,
      "",
      "### Deterministic Risk Signals",
      ...deterministicReasons
        .slice(0, limits.maxReasons)
        .map((r) => `- ${truncateText(neutralizeCommentText(r), limits.reasonChars)}`),
      "",
      ...(summary ? ["### AI Review", truncateText(neutralizeCommentText(summary), limits.extraChars), ""] : []),
      ...(params.stage2Summary
        ? [
            "### Stage 2: Deep Review & Auto-Fix (Orca Bot)",
            truncateText(neutralizeCommentText(params.stage2Summary), limits.extraChars),
            "",
          ]
        : []),
      "### Active Findings",
      ...findingLines,
      "",
      ...(uncovered && uncovered.length > 0
        ? [
            "### 未レビュー（自動マージ不可）",
            ...uncovered
              .slice(0, limits.maxUncovered)
              .map((p) => `- \`${truncateText(neutralizeCommentText(p), limits.reasonChars)}\``),
            ...(uncovered.length > limits.maxUncovered ? [`- …他 ${uncovered.length - limits.maxUncovered} 件`] : []),
            "",
          ]
        : []),
      ...(verdictSummary
        ? ["### Verdict", truncateText(neutralizeCommentText(verdictSummary), limits.extraChars), ""]
        : []),
      "> Stop AI review at any time by adding the `ai-review:paused` label. Dismiss an individual finding by replying with `[wontfix] <fingerprint>`.",
      "",
      serializeStateMarker(markerState),
    ].join("\n");
  };

  const generous = {
    maxFindings: 30,
    summaryChars: Number.MAX_SAFE_INTEGER,
    failureChars: Number.MAX_SAFE_INTEGER,
    maxReasons: Number.MAX_SAFE_INTEGER,
    reasonChars: Number.MAX_SAFE_INTEGER,
    maxUncovered: 50,
    extraChars: Number.MAX_SAFE_INTEGER,
  };
  let body = buildBody(state, generous);
  if (body.length <= MAX_COMMENT_CHARS) return body;

  const compact = {
    maxFindings: 12,
    summaryChars: 180,
    failureChars: 260,
    maxReasons: 8,
    reasonChars: 180,
    maxUncovered: 20,
    extraChars: 700,
  };
  body = buildBody(state, compact);
  if (body.length <= MAX_COMMENT_CHARS) return body;

  const fittedState = fitStateForComment(state);
  body = buildBody(fittedState, compact);
  if (body.length <= MAX_COMMENT_CHARS) return body;

  // Final fallback: keep the readable head within budget and preserve the
  // complete state marker at the end, where parseStateFromComment reads it.
  const marker = serializeStateMarker(fittedState);
  const head = body.slice(0, body.lastIndexOf(STATE_MARKER_PREFIX));
  const budget = Math.max(0, MAX_COMMENT_CHARS - marker.length - 1);
  return `${truncateText(head, budget)}\n${marker}`;
}
