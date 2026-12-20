/** The task about a running attempt: verify Claude's completion claims. */

import type { ClaimVerdict, Plan } from "../../core/types.ts";
import { type Json, validateChoice } from "../jev-client.ts";
import { CLAIM_MET, CLAIM_NOT_MET, CLAIM_UNKNOWN, VERIFY_CLAIMS_RULES } from "../prompts.ts";
import { taskBrief } from "./brief.ts";

const CLAIM_VERDICTS: ClaimVerdict[] = [CLAIM_MET, CLAIM_NOT_MET, CLAIM_UNKNOWN];

/** Parallel verification questions: one MET/NOT_MET/UNKNOWN choice per completion claim. */
export function buildVerifyClaims(plan: Plan, claims: string[]): Record<string, unknown> {
  const questions: Record<string, unknown> = {};
  const brief = taskBrief(plan);
  claims.forEach((claim, i) => {
    questions[`claim_${i + 1}`] = {
      type: "choice",
      criteria: new Map([
        [CLAIM_MET, `Visibly satisfied on this page: ${claim}`],
        [CLAIM_NOT_MET, `Not yet satisfied on this page: ${claim}`],
        [CLAIM_UNKNOWN, "Cannot tell from the current page observation"],
      ]),
      instructions: { ...brief, claim, rules: VERIFY_CLAIMS_RULES },
    };
  });
  return questions;
}

export function parseVerifyClaims(answers: Json, claims: string[]): Map<string, ClaimVerdict> {
  const verdicts = new Map<string, ClaimVerdict>();
  claims.forEach((claim, i) => {
    const choice = validateChoice(answers[`claim_${i + 1}`] ?? {}, CLAIM_VERDICTS).choice as ClaimVerdict;
    verdicts.set(claim, choice);
  });
  return verdicts;
}
