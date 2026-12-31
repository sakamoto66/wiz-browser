/**
 * Normalizes untrusted model output into review findings.
 * Nothing is dropped silently: an interpretable P0/P1 that cannot be kept
 * (missing required fields, or cut by the per-chunk cap) counts as a
 * droppedBlocker so publish can refuse auto-merge.
 */

import { createHash } from "node:crypto";
import type { ReviewPerspective, RiskLevel } from "./risk.ts";
import type { ReviewFinding, Severity } from "./state.ts";

/** Per-chunk ceiling on kept findings; severity order decides what survives. */
export const MAX_FINDINGS_PER_CHUNK = 8;
const MAX_SUMMARY_CHARS = 500;
const MAX_FAILURE_CHARS = 800;

interface AiModelFinding {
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
  const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return normalized === "low" || normalized === "medium" || normalized === "high" ? normalized : "medium";
}

const PERSPECTIVES: ReviewPerspective[] = ["correctness", "security", "architecture", "performance", "docs"];

function sanitizePerspective(raw: unknown): ReviewPerspective {
  return typeof raw === "string" && PERSPECTIVES.includes(raw as ReviewPerspective)
    ? (raw as ReviewPerspective)
    : "correctness";
}

/** Case-insensitive: "p1", " P0 " and "P2" all parse; P3 and anything else does not. */
function parseSeverity(raw: unknown): Severity | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toUpperCase();
  return normalized === "P0" || normalized === "P1" || normalized === "P2" ? normalized : null;
}

const SEVERITY_RANK: Record<Severity, number> = { P0: 0, P1: 1, P2: 2 };

export interface SanitizedFindings {
  findings: ReviewFinding[];
  /** Interpretable P0/P1 findings that were dropped (missing fields or cut by the cap). */
  droppedBlockers: number;
  /** Files the dropped blockers pointed at ("unknown" when the model gave none). */
  droppedBlockerFiles: string[];
  /** Dropped P2 findings and unparseable entries (reported as a count only). */
  dropped: number;
}

export function sanitizeFindings(raw: unknown): SanitizedFindings {
  const empty: SanitizedFindings = { findings: [], droppedBlockers: 0, droppedBlockerFiles: [], dropped: 0 };
  if (!Array.isArray(raw)) return empty;

  let droppedBlockers = 0;
  let dropped = 0;
  const droppedBlockerFiles: string[] = [];
  const parsed: { finding: ReviewFinding; order: number }[] = [];

  (raw as AiModelFinding[]).forEach((item, order) => {
    if (!item || typeof item !== "object") {
      dropped += 1;
      return;
    }
    const severity = parseSeverity(item.severity);
    if (!severity) {
      dropped += 1; // P3 or uninterpretable severities are dropped by design.
      return;
    }
    // Model text is untrusted: never let it forge the state marker that
    // parseStateFromComment looks for in the management comment.
    const neutralize = (text: string) => text.replaceAll("<!--", "&lt;!--");
    const summary = neutralize(typeof item.summary === "string" ? item.summary.trim().slice(0, MAX_SUMMARY_CHARS) : "");
    const failureScenario = neutralize(
      typeof item.failureScenario === "string" ? item.failureScenario.trim().slice(0, MAX_FAILURE_CHARS) : "",
    );
    if (!summary || !failureScenario) {
      if (severity === "P0" || severity === "P1") {
        droppedBlockers += 1;
        droppedBlockerFiles.push(typeof item.file === "string" && item.file.trim() ? item.file.trim() : "unknown");
      } else dropped += 1;
      return;
    }
    const file = neutralize(typeof item.file === "string" && item.file.trim() ? item.file.trim() : "unknown");
    const perspective = sanitizePerspective(item.perspective);
    const confidence =
      typeof item.confidence === "string" && item.confidence.trim().toLowerCase() === "high" ? "high" : "medium";
    // Hash the whole text: an ASCII slug of a Japanese summary is empty, so
    // distinct findings used to collide on "<perspective>:<file>:issue".
    const line = typeof item.line === "number" && Number.isInteger(item.line) && item.line > 0 ? item.line : undefined;
    const hash = createHash("sha256")
      .update(`${summary}|${failureScenario}|${line ?? ""}`)
      .digest("hex")
      .slice(0, 10);
    parsed.push({
      order,
      finding: {
        // The model's own fingerprint is ignored: the prompt asks for none, and a copied one merges two findings.
        fingerprint: `${perspective}:${file}:${hash}`,
        severity,
        perspective,
        file,
        line: typeof item.line === "number" && Number.isInteger(item.line) && item.line > 0 ? item.line : undefined,
        summary,
        failureScenario,
        confidence,
        autofixable: false,
        stage: "ai",
      },
    });
  });

  parsed.sort((a, b) => SEVERITY_RANK[a.finding.severity] - SEVERITY_RANK[b.finding.severity] || a.order - b.order);
  const kept = parsed.slice(0, MAX_FINDINGS_PER_CHUNK);
  for (const cut of parsed.slice(MAX_FINDINGS_PER_CHUNK)) {
    if (cut.finding.severity === "P0" || cut.finding.severity === "P1") {
      droppedBlockers += 1;
      droppedBlockerFiles.push(cut.finding.file);
    } else dropped += 1;
  }

  return { findings: kept.map((k) => k.finding), droppedBlockers, droppedBlockerFiles, dropped };
}
