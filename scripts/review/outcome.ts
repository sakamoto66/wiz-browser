/**
 * Deterministic review decision: what the AI reported in, labels/verdict and
 * auto-merge out. Fail-closed: every condition must hold, and the caller
 * re-checks labels/head immediately before enabling auto-merge.
 */

import type { RiskLevel } from "./risk.ts";
import { LABEL_APPROVED, LABEL_DO_NOT_MERGE, LABEL_NEEDS_HUMAN, LABEL_PAUSED } from "./state.ts";

/** A larger diff is not auto-merged: a script cannot tell whether the model read all of it. */
export const MAX_AUTO_MERGE_DIFF_CHARS = 55_000;

export interface ReviewOutcomeInput {
  finalRisk: RiskLevel;
  blockerCount: number;
  droppedBlockers: number;
  /** Findings beyond the persisted cap, held as a count only. */
  overflowCount?: number;
  uncoveredCount: number;
  /** Every changed file is cumulatively covered by an `ok` review at its current patch hash. */
  coverageComplete: boolean;
  diffChars: number;
  baseIsDefaultBranch: boolean;
  isDraft: boolean;
  labels: readonly string[];
}

export interface ReviewOutcome {
  verdict: "approved" | "needs_human";
  autoMerge: boolean;
  addLabels: string[];
  removeLabels: string[];
  reasons: string[];
}

export function decideReviewOutcome(input: ReviewOutcomeInput): ReviewOutcome {
  const reasons = [
    input.finalRisk !== "low" ? `リスクが ${input.finalRisk}` : "",
    input.blockerCount > 0 ? `P0/P1 が ${input.blockerCount} 件` : "",
    input.droppedBlockers > 0 ? `捨てられた P0/P1 指摘が ${input.droppedBlockers} 件` : "",
    (input.overflowCount ?? 0) > 0 ? `上限を超えた指摘が ${input.overflowCount} 件（件数のみ保持）` : "",
    input.uncoveredCount > 0 ? `未レビューの変更ファイルが ${input.uncoveredCount} 件` : "",
    input.coverageComplete ? "" : "累積被覆が完了していない",
    input.diffChars > MAX_AUTO_MERGE_DIFF_CHARS ? `差分が ${MAX_AUTO_MERGE_DIFF_CHARS} 文字を超える` : "",
    input.baseIsDefaultBranch ? "" : "base が既定ブランチでない",
    input.isDraft ? "Draft" : "",
    input.labels.includes(LABEL_DO_NOT_MERGE) ? "do-not-merge ラベル" : "",
    input.labels.includes(LABEL_PAUSED) ? `${LABEL_PAUSED} ラベル` : "",
  ].filter(Boolean);

  if (reasons.length === 0) {
    return {
      verdict: "approved",
      autoMerge: true,
      addLabels: [LABEL_APPROVED],
      removeLabels: [LABEL_NEEDS_HUMAN],
      reasons,
    };
  }
  // needs-human-review is a bot-managed output label; its presence never blocks by itself.
  return {
    verdict: "needs_human",
    autoMerge: false,
    addLabels: [LABEL_NEEDS_HUMAN],
    removeLabels: [LABEL_APPROVED],
    reasons,
  };
}

/** Second line of defence at enable time: labels/head re-read from the API must still match the reviewed state. */
export function autoMergeStillEligible(input: {
  expectedHeadSha: string;
  headSha: string;
  labels: readonly string[];
  expectedBaseRefName?: string;
  baseRefName?: string;
}): boolean {
  return (
    input.headSha === input.expectedHeadSha &&
    (input.expectedBaseRefName === undefined || input.baseRefName === input.expectedBaseRefName) &&
    !input.labels.includes(LABEL_DO_NOT_MERGE) &&
    !input.labels.includes(LABEL_PAUSED)
  );
}
