/**
 * Renders the result of the Pi shadow review (`.github/workflows/pi-review-shadow.md`) into the job summary.
 * Read-only by design: no comment, label or merge, so it can be compared with Stage 1 on the same PR.
 */

import { appendFileSync, readFileSync } from "node:fs";
import { sanitizeFindings, sanitizeRisk } from "./findings.ts";
import { createInitialState, renderReviewComment } from "./state.ts";

interface SubmitReview {
  type: string;
  ai_risk?: unknown;
  summary?: unknown;
  findings?: unknown;
}

const output = JSON.parse(readFileSync(process.env.GH_AW_AGENT_OUTPUT ?? "", "utf8")) as { items?: SubmitReview[] };
const review = output.items?.find((item) => item.type === "submit_review");
if (!review) throw new Error("The agent did not call submit_review.");

const aiRisk = sanitizeRisk(review.ai_risk);
const findings = sanitizeFindings(JSON.parse(String(review.findings ?? "[]")));
const body = renderReviewComment({
  state: { ...createInitialState(aiRisk), stage1AiRisk: aiRisk, findings },
  deterministicReasons: ["shadow run: deterministic triage is not evaluated"],
  perspectives: [],
  stage1Summary: String(review.summary ?? ""),
});

const report = `## Pi shadow review (AI risk: ${aiRisk}, findings: ${findings.length})\n\n${body}\n`;
const summaryPath = process.env.GITHUB_STEP_SUMMARY;
if (summaryPath) appendFileSync(summaryPath, report);
else process.stdout.write(report);
