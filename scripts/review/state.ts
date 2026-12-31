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

export const REVIEW_COMMENT_MARKER = "<!-- wiz-ai-review:comment -->";
export const STATE_MARKER_PREFIX = "<!-- wiz-ai-review:state ";
export const STATE_MARKER_SUFFIX = " -->";

export const LABEL_PAUSED = "ai-review:paused";
export const LABEL_APPROVED = "ai-review:approved";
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
  stage: "ai";
}

export interface ReviewState {
  version: 1;
  deterministicRisk: RiskLevel;
  aiRisk?: RiskLevel;
  reviewedSha?: string;
  reviewRound: number;
  consecutiveAllFailed: number;
  /** Cumulative coverage: changed-file path -> patch hash last reviewed `ok`. */
  coverage: Record<string, string>;
  findings: ReviewFinding[];
  dismissedFingerprints: string[];
  verdict: "pending" | "approved" | "needs_human" | "cap_reached";
  updatedAt: string;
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
    reviewRound: 0,
    consecutiveAllFailed: 0,
    coverage: {},
    findings: [],
    dismissedFingerprints: [],
    verdict: "pending",
    updatedAt: new Date().toISOString(),
  };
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

function normalizeFinding(raw: ReviewFinding): ReviewFinding {
  // Comments written by the previous two-stage reviewer carry stage1/stage2 stages.
  return { ...raw, stage: "ai" };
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
    const coverage: Record<string, string> = {};
    if (parsed.coverage && typeof parsed.coverage === "object") {
      for (const [path, hash] of Object.entries(parsed.coverage)) {
        if (typeof hash === "string" && hash) coverage[path] = hash;
      }
    }
    const aiRisk =
      parsed.aiRisk === "low" || parsed.aiRisk === "medium" || parsed.aiRisk === "high" ? parsed.aiRisk : undefined;
    return {
      ...createInitialState(parsed.deterministicRisk ?? "low"),
      ...parsed,
      aiRisk,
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
    if (!byKey.has(normalized.fingerprint)) {
      newlyAdded.push(normalized);
    }
    byKey.set(normalized.fingerprint, normalized);
  }

  return { active: [...byKey.values()], newlyAdded };
}

export function renderReviewComment(params: {
  state: ReviewState;
  deterministicReasons: readonly string[];
  perspectives: readonly ReviewPerspective[];
  summary?: string;
  verdictSummary?: string;
  uncovered?: readonly string[];
}): string {
  const { state, deterministicReasons, perspectives, summary, verdictSummary, uncovered } = params;
  const finalRisk = maxRisk(state.deterministicRisk, state.aiRisk);
  const findingLines =
    state.findings.length === 0
      ? ["- ブロッカー指摘はありません。"]
      : state.findings.map(
          (f) =>
            `- **[${f.severity}]** \`${f.perspective}\` \`${f.file}${f.line ? `:${f.line}` : ""}\` (confidence: ${f.confidence}): ${f.summary} — _壊れる根拠_: ${f.failureScenario} (\`${f.fingerprint}\`)`,
        );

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
    `| Covered Files | ${Object.keys(state.coverage).length} |`,
    "",
    "### Deterministic Risk Signals",
    ...deterministicReasons.map((r) => `- ${r}`),
    "",
    ...(summary ? ["### AI Review", summary, ""] : []),
    "### Active Findings",
    ...findingLines,
    "",
    ...(uncovered && uncovered.length > 0
      ? ["### 未レビュー（自動マージ不可）", ...uncovered.map((p) => `- \`${p}\``), ""]
      : []),
    ...(verdictSummary ? ["### Verdict", verdictSummary, ""] : []),
    "> Stop AI review at any time by adding the `ai-review:paused` label. Dismiss an individual finding by replying with `[wontfix] <fingerprint>`.",
    "",
    serializeStateMarker(state),
  ].join("\n");
}
