/** Normalizes untrusted model output into review risk and findings. */

import type { ReviewPerspective, RiskLevel } from "./risk.ts";
import type { ReviewFinding } from "./state.ts";

interface AiModelFinding {
  fingerprint?: unknown;
  severity?: unknown;
  perspective?: unknown;
  file?: unknown;
  line?: unknown;
  summary?: unknown;
  failureScenario?: unknown;
  confidence?: unknown;
  autofixable?: unknown;
}

export function sanitizeRisk(raw: unknown): RiskLevel {
  return raw === "low" || raw === "medium" || raw === "high" ? raw : "medium";
}

function sanitizePerspective(raw: unknown): ReviewPerspective {
  const valid: ReviewPerspective[] = ["correctness", "security", "architecture", "performance", "docs"];
  return valid.includes(raw as ReviewPerspective) ? (raw as ReviewPerspective) : "correctness";
}

export function sanitizeFindings(raw: unknown): ReviewFinding[] {
  if (!Array.isArray(raw)) return [];
  const results: ReviewFinding[] = [];
  for (const item of raw as AiModelFinding[]) {
    if (!item || typeof item !== "object") continue;
    const severity = item.severity === "P0" || item.severity === "P1" || item.severity === "P2" ? item.severity : null;
    if (!severity) continue; // P3 or invalid severities are strictly dropped.
    const file = typeof item.file === "string" && item.file.trim() ? item.file.trim() : "unknown";
    const summary = typeof item.summary === "string" && item.summary.trim() ? item.summary.trim() : "";
    const failureScenario =
      typeof item.failureScenario === "string" && item.failureScenario.trim() ? item.failureScenario.trim() : "";
    if (!summary || !failureScenario) continue;
    const perspective = sanitizePerspective(item.perspective);
    const confidence = item.confidence === "high" ? "high" : "medium";
    const rawFp = typeof item.fingerprint === "string" && item.fingerprint.trim() ? item.fingerprint.trim() : "";
    const slug = summary
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 36);
    results.push({
      fingerprint: rawFp || `${perspective}:${file}:${slug || "issue"}`,
      severity,
      perspective,
      file,
      line: typeof item.line === "number" && Number.isInteger(item.line) && item.line > 0 ? item.line : undefined,
      summary,
      failureScenario,
      confidence,
      autofixable: Boolean(item.autofixable) && severity === "P1" && confidence === "high",
      stage: "stage1",
    });
  }
  return results;
}
