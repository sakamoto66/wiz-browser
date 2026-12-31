/**
 * publish step (`if: always()`): aggregates chunk results into the single
 * management comment, labels, and the fail-closed auto-merge decision.
 * Runs even when analyze failed entirely — the review must never vanish.
 * In shadow mode (REVIEW_MODE != "live") it writes only the job summary:
 * no comment, no labels, no auto-merge.
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { ChunkResult } from "./analyze.ts";
import {
  autoMergeEnabled,
  disableAutoMerge,
  editLabels,
  enableAutoMerge,
  fetchComments,
  upsertComment,
  viewPr,
} from "./gh.ts";
import { autoMergeStillEligible, decideReviewOutcome } from "./outcome.ts";
import type { PreparePacket } from "./prepare.ts";
import { workFile } from "./prepare.ts";
import { maxRisk, type RiskLevel } from "./risk.ts";
import {
  collectDismissedFingerprints,
  createInitialState,
  deduplicateFindings,
  findBotStateComment,
  LABEL_APPROVED,
  LABEL_DO_NOT_MERGE,
  LABEL_NEEDS_HUMAN,
  LABEL_PAUSED,
  MAX_CONSECUTIVE_ALL_FAILED,
  parseStateFromComment,
  type ReviewFinding,
  type ReviewState,
  renderReviewComment,
} from "./state.ts";

interface ResultsFile {
  results?: ChunkResult[];
}

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeSummary(lines: string[]): void {
  const path = process.env.GITHUB_STEP_SUMMARY;
  if (path) appendFileSync(path, [...lines, ""].join("\n"));
  else process.stdout.write([...lines, ""].join("\n"));
}

/** Paths whose current patch was reviewed `ok` in this run (truncated patches never count). */
export function newlyCoveredPaths(packet: PreparePacket, results: readonly ChunkResult[]): Map<string, string> {
  const okChunkIds = new Set(results.filter((r) => r.status === "ok").map((r) => r.chunkId));
  const filesByPath = new Map(packet.files.map((f) => [f.path, f]));
  const covered = new Map<string, string>();
  for (const chunk of packet.chunks) {
    if (!okChunkIds.has(chunk.id)) continue;
    for (const path of chunk.files) {
      const file = filesByPath.get(path);
      if (file && !file.truncated) covered.set(path, file.patchHash);
    }
  }
  return covered;
}

interface Aggregation {
  active: ReviewFinding[];
  incoming: ReviewFinding[];
  aiRisk?: RiskLevel;
  droppedBlockers: number;
  dropped: number;
  okCount: number;
}

function aggregate(
  packet: PreparePacket,
  results: readonly ChunkResult[],
  prevState: ReviewState,
  dismissed: string[],
): Aggregation {
  const incoming: ReviewFinding[] = [];
  let droppedBlockers = 0;
  let dropped = 0;
  let okCount = 0;
  let aiRisk: RiskLevel | undefined;
  for (const result of results) {
    droppedBlockers += result.droppedBlockers;
    dropped += result.dropped;
    if (result.status === "ok") {
      okCount += 1;
      incoming.push(...result.findings);
      if (result.aiRisk === "low" || result.aiRisk === "medium" || result.aiRisk === "high") {
        aiRisk = maxRisk(aiRisk, result.aiRisk);
      }
    }
  }

  const changedPaths = new Set(packet.files.map((f) => f.path));
  const chunkByFile = new Map<string, string>();
  for (const chunk of packet.chunks) {
    for (const path of chunk.files) chunkByFile.set(path, chunk.mode);
  }
  const incomingByFingerprint = new Set(incoming.map((f) => f.fingerprint));
  const prevFingerprints = new Set(prevState.findings.map((f) => f.fingerprint));

  // Previous findings survive unless their file left the diff, or a verify-only
  // pass re-read the file and did not report them again (resolved).
  const keptPrev = prevState.findings.filter((f) => {
    if (!changedPaths.has(f.file)) return false;
    if (chunkByFile.get(f.file) === "verify_only" && !incomingByFingerprint.has(f.fingerprint)) return false;
    return true;
  });

  // A verify-only pass never introduces brand-new P2 findings (checked here per file,
  // unlike carryover files which are read as a normal full review).
  const filteredIncoming = incoming.filter(
    (f) => !(chunkByFile.get(f.file) === "verify_only" && f.severity === "P2" && !prevFingerprints.has(f.fingerprint)),
  );

  const { active } = deduplicateFindings(keptPrev, filteredIncoming, dismissed, "full");
  return { active, incoming: filteredIncoming, aiRisk, droppedBlockers, dropped, okCount };
}

function labelGuard(): void {
  const prNumber = Number(process.env.PR_NUMBER ?? "");
  const label = process.env.LABEL_NAME ?? "";
  if (!Number.isInteger(prNumber) || prNumber <= 0) return;
  if (label !== LABEL_DO_NOT_MERGE && label !== LABEL_PAUSED) return;
  if (autoMergeEnabled(prNumber)) disableAutoMerge(prNumber);
  const pr = viewPr(prNumber);
  const labels = pr.labels.map((l) => l.name);
  if (labels.includes(LABEL_APPROVED)) editLabels(prNumber, labels, [], [LABEL_APPROVED]);
  process.stdout.write(`label-guard: auto-merge disabled for ${label}\n`);
}

function publish(): void {
  const packet = readJson<PreparePacket>(workFile("prepare.json"));
  const resultsFile = readJson<ResultsFile>(workFile("results.json"));
  const results = resultsFile?.results ?? [];
  const shadow = process.env.REVIEW_MODE !== "live";

  if (!packet?.prNumber) {
    writeSummary([
      "## AI Review (publish)",
      "- prepare の結果がありません。レビューは投稿されませんでした（シャドー/エラー経路）。",
    ]);
    return;
  }

  const fresh = viewPr(packet.prNumber);
  if (fresh.headRefOid !== packet.headSha) {
    writeSummary([
      "## AI Review (publish)",
      `- stale run: head は ${packet.headSha.slice(0, 7)} から ${fresh.headRefOid.slice(0, 7)} へ進んでいます。新しい実行がレビューします。`,
    ]);
    return;
  }

  const comments = fetchComments(packet.repo, packet.prNumber);
  const botComment = findBotStateComment(comments);
  const prevState: ReviewState =
    (botComment && parseStateFromComment(botComment.body)) || createInitialState(packet.deterministicRisk as RiskLevel);
  const dismissed = [...new Set([...prevState.dismissedFingerprints, ...collectDismissedFingerprints(comments)])];

  const agg = aggregate(packet, results, prevState, dismissed);

  // Cumulative coverage: previously covered patches that are still current, plus this run's `ok` files.
  const coverage: Record<string, string> = {};
  for (const file of packet.files) {
    if (file.coveredBefore) coverage[file.path] = file.patchHash;
  }
  for (const [path, hash] of newlyCoveredPaths(packet, results)) coverage[path] = hash;

  const isDependabotPath = packet.isDependabot && !packet.isFork;
  const uncoveredNow = isDependabotPath
    ? []
    : packet.files.filter((f) => coverage[f.path] !== f.patchHash).map((f) => f.path);
  const coverageComplete = isDependabotPath ? true : uncoveredNow.length === 0;

  const allFailed = packet.chunks.length > 0 && agg.okCount === 0;
  const countedRound = agg.okCount > 0 || packet.mode === "deterministic_only";
  const reviewRound = countedRound ? prevState.reviewRound + 1 : prevState.reviewRound;
  const consecutiveAllFailed = allFailed ? prevState.consecutiveAllFailed + 1 : 0;

  const finalRisk = maxRisk(packet.deterministicRisk as RiskLevel, agg.aiRisk);
  const blockerCount = agg.active.filter((f) => f.severity === "P0" || f.severity === "P1").length;
  const freshLabels = fresh.labels.map((l) => l.name);
  const outcome = decideReviewOutcome({
    finalRisk,
    blockerCount,
    droppedBlockers: agg.droppedBlockers,
    uncoveredCount: uncoveredNow.length,
    coverageComplete,
    diffChars: packet.diffChars,
    baseIsDefaultBranch: packet.baseIsDefaultBranch,
    isDraft: fresh.isDraft,
    labels: freshLabels,
  });

  const verdict =
    packet.mode === "cap_reached" && blockerCount > 0
      ? "cap_reached"
      : consecutiveAllFailed >= MAX_CONSECUTIVE_ALL_FAILED
        ? "needs_human"
        : outcome.verdict;

  const usageTotal = results.reduce(
    (acc, r) => ({
      prompt: acc.prompt + (r.usage?.promptTokens ?? 0),
      completion: acc.completion + (r.usage?.completionTokens ?? 0),
    }),
    { prompt: 0, completion: 0 },
  );
  const chunkLine = `chunks: ok=${agg.okCount} / total=${packet.chunks.length}（failed=${results.filter((r) => r.status === "failed").length}, invalid=${results.filter((r) => r.status === "invalid").length}） / tokens prompt=${usageTotal.prompt} completion=${usageTotal.completion}`;

  const nextState: ReviewState = {
    ...prevState,
    deterministicRisk: packet.deterministicRisk as RiskLevel,
    aiRisk: agg.aiRisk ?? prevState.aiRisk,
    reviewedSha: fresh.headRefOid,
    reviewRound,
    consecutiveAllFailed,
    coverage,
    findings: agg.active,
    dismissedFingerprints: dismissed,
    verdict,
    updatedAt: new Date().toISOString(),
  };

  const reasonsText = outcome.reasons.length > 0 ? outcome.reasons.join(" / ") : "全条件を満たす";
  writeSummary([
    "## AI Review",
    shadow ? "- mode: shadow（コメント・ラベル・自動マージは行いません）" : "- mode: live",
    `- deterministic risk: \`${packet.deterministicRisk}\` / final risk: \`${finalRisk}\``,
    `- verdict(autoMerge=${outcome.autoMerge}): \`${outcome.verdict}\` — ${reasonsText}`,
    `- ${chunkLine}`,
    `- droppedBlockers=${agg.droppedBlockers} droppedP2=${agg.dropped} uncovered=${uncoveredNow.length}`,
    ...(packet.error ? [`- prepare error: ${packet.error}`] : []),
    ...results.filter((r) => r.error).map((r) => `- chunk ${r.chunkId} ${r.status}: ${r.error}`),
  ]);

  if (shadow) {
    process.stdout.write(
      `publish (shadow): verdict=${outcome.verdict} autoMerge=${outcome.autoMerge} reasons=${reasonsText}\n`,
    );
    return;
  }

  let note: string;
  if (outcome.autoMerge) {
    // Re-read labels/head immediately before enabling: anything changed mid-review cancels it.
    const recheck = viewPr(packet.prNumber);
    const recheckLabels = recheck.labels.map((l) => l.name);
    if (
      !autoMergeStillEligible({ expectedHeadSha: packet.headSha, headSha: recheck.headRefOid, labels: recheckLabels })
    ) {
      editLabels(packet.prNumber, recheckLabels, [LABEL_NEEDS_HUMAN], [LABEL_APPROVED]);
      note = "自動マージ対象でしたが、有効化直前の再確認でラベルまたは head が変化していたため有効化しませんでした。";
    } else {
      editLabels(packet.prNumber, recheckLabels, outcome.addLabels, outcome.removeLabels);
      note = enableAutoMerge(packet.prNumber, packet.headSha);
    }
  } else {
    editLabels(packet.prNumber, freshLabels, outcome.addLabels, outcome.removeLabels);
    note =
      consecutiveAllFailed >= MAX_CONSECUTIVE_ALL_FAILED
        ? `AI レビューが ${MAX_CONSECUTIVE_ALL_FAILED} 回連続で全滅したため人へ引き継ぎました（${reasonsText}）。`
        : `人レビューが必要です（${reasonsText}）。`;
  }

  const summaryText = [
    `モード: \`${packet.mode}\` / ラウンド: ${reviewRound}`,
    chunkLine,
    agg.droppedBlockers > 0 ? `捨てられた P0/P1 指摘: ${agg.droppedBlockers} 件（自動マージ不可）` : "",
    packet.aiEnabled ? "" : "AI レビューなし（決定論判定のみ）。",
  ]
    .filter(Boolean)
    .join("\n");

  upsertComment(
    packet.repo,
    packet.prNumber,
    botComment?.id ?? null,
    renderReviewComment({
      state: nextState,
      deterministicReasons: packet.deterministicReasons,
      perspectives: packet.perspectives,
      summary: summaryText,
      verdictSummary: note,
      uncovered: uncoveredNow,
    }),
  );
}

const command = process.argv[2];
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  if (command === "publish") publish();
  else if (command === "label-guard") labelGuard();
  else throw new Error("Usage: publish.ts publish|label-guard");
}
