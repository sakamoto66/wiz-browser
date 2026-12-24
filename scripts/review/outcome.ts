/** Deterministic Stage 1 decision: what the AI reported in, labels, verdict and auto-merge out. */

import type { RiskLevel } from "./risk.ts";
import {
  canFinishInStage1,
  LABEL_APPROVED,
  LABEL_DEEP_NEEDED,
  LABEL_NEEDS_HUMAN,
  type ReviewState,
  type Stage1GateResult,
} from "./state.ts";

/** A larger diff is not auto-merged: a script cannot tell whether the model read all of it. */
export const MAX_AUTO_MERGE_DIFF_CHARS = 55_000;

export interface Stage1Outcome {
  needsStage2: boolean;
  verdict: ReviewState["verdict"];
  autoMerge: boolean;
  addLabels: string[];
  removeLabels: string[];
  reasons: string[];
}

export function decideStage1Outcome(input: {
  mode: Stage1GateResult["mode"];
  risk: RiskLevel;
  blockerCount: number;
  diffChars: number;
  findingsReadable: boolean;
  isDraft: boolean;
  labels: readonly string[];
}): Stage1Outcome {
  const diffTruncated = input.diffChars > MAX_AUTO_MERGE_DIFF_CHARS;
  const reasons = [
    input.risk !== "low" ? `リスクが ${input.risk}` : "",
    input.blockerCount > 0 ? `P0/P1 が ${input.blockerCount} 件` : "",
    diffTruncated ? `差分が ${MAX_AUTO_MERGE_DIFF_CHARS} 文字を超える` : "",
    input.findingsReadable ? "" : "AI の指摘を読み取れない",
    input.isDraft ? "Draft" : "",
    input.labels.includes("do-not-merge") ? "do-not-merge ラベル" : "",
  ].filter(Boolean);
  const finished =
    canFinishInStage1({ mode: input.mode, risk: input.risk, blockerCount: input.blockerCount, diffTruncated }) &&
    input.findingsReadable;

  if (finished && reasons.length === 0) {
    return {
      needsStage2: false,
      verdict: "approved",
      autoMerge: true,
      addLabels: [LABEL_APPROVED],
      removeLabels: [LABEL_DEEP_NEEDED, LABEL_NEEDS_HUMAN],
      reasons,
    };
  }
  // gha_full is the offline substitute for Stage 2, and a finished review only lacks a human's go-ahead.
  if (finished || input.mode === "gha_full") {
    return {
      needsStage2: false,
      verdict: "needs_human",
      autoMerge: false,
      addLabels: [LABEL_NEEDS_HUMAN],
      removeLabels: [LABEL_APPROVED, LABEL_DEEP_NEEDED],
      reasons,
    };
  }
  return {
    needsStage2: true,
    verdict: "pending",
    autoMerge: false,
    addLabels: [LABEL_DEEP_NEEDED],
    removeLabels: [LABEL_APPROVED],
    reasons,
  };
}
