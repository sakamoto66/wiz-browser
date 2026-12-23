/**
 * Renders the result of the Pi shadow review (`.github/workflows/pi-review-shadow.md`) into the job summary.
 * Read-only by design: no comment, label or merge, so it can be compared with Stage 1 on the same PR.
 */

import { appendFileSync, readFileSync } from "node:fs";
import { sanitizeFindings, sanitizeRisk } from "./findings.ts";
import type { ReviewFinding } from "./state.ts";

interface SubmitReview {
  type: string;
  ai_risk?: unknown;
  summary?: unknown;
  findings?: unknown;
}

/** Returns null when the model sent something other than a JSON array, so it is not read as "no findings". */
function parseFindings(raw: unknown): ReviewFinding[] | null {
  try {
    const parsed: unknown = JSON.parse(String(raw));
    return Array.isArray(parsed) ? sanitizeFindings(parsed) : null;
  } catch {
    return null;
  }
}

function formatFinding(f: ReviewFinding): string {
  const location = f.line ? `${f.file}:${f.line}` : f.file;
  return `- **[${f.severity}]** \`${f.perspective}\` \`${location}\` (confidence: ${f.confidence}): ${f.summary} — _壊れる根拠_: ${f.failureScenario}`;
}

const output = JSON.parse(readFileSync(process.env.GH_AW_AGENT_OUTPUT ?? "", "utf8")) as { items?: SubmitReview[] };
const review = output.items?.find((item) => item.type === "submit_review");
if (!review) throw new Error("The agent did not call submit_review.");

const findings = parseFindings(review.findings);
let findingLines = ["指摘の JSON を読み取れませんでした。指摘なしではありません。"];
if (findings) findingLines = findings.length > 0 ? findings.map(formatFinding) : ["指摘なし"];

const report = [
  "## Pi shadow review",
  "",
  `AI risk: \`${sanitizeRisk(review.ai_risk)}\` / findings: ${findings ? findings.length : "unreadable"}`,
  "",
  String(review.summary ?? ""),
  "",
  "### Findings",
  ...findingLines,
  "",
].join("\n");

const summaryPath = process.env.GITHUB_STEP_SUMMARY;
if (summaryPath) appendFileSync(summaryPath, report);
else process.stdout.write(report);
