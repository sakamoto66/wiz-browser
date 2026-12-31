/**
 * publish step (`if: always()`): aggregates chunk results into the single
 * management comment, labels, and the fail-closed auto-merge decision.
 * Runs even when analyze failed entirely — the review must never vanish.
 * In shadow mode (REVIEW_MODE != "live") it writes only the job summary
 * (findings and perspective checks included, for acceptance judgement):
 * no comment, no labels, no auto-merge.
 *
 * Re-runs of the same head must never lose a blocker: dropped blockers make
 * a chunk invalid (no coverage), per-file AI risk persists in state, a
 * previous finding is only resolved by an `ok` verify pass that reports no
 * finding for the file, and a PR with zero reviewable files never merges.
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
  markDraft,
  upsertComment,
  viewPr,
} from "./gh.ts";
import { autoMergeStillEligible, decideReviewOutcome, type ReviewOutcome } from "./outcome.ts";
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
  MAX_PERSISTED_FINDINGS,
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
  const resultByChunk = new Map(results.map((r) => [r.chunkId, r]));
  for (const result of results) {
    droppedBlockers += result.droppedBlockers;
    dropped += result.dropped;
    // Findings from an `invalid` chunk are real model output and fail-safe to
    // show; only coverage (newlyCoveredPaths) is restricted to `ok` chunks.
    if (result.status === "ok" || result.status === "invalid") {
      incoming.push(...result.findings);
      if (result.aiRisk === "low" || result.aiRisk === "medium" || result.aiRisk === "high") {
        aiRisk = maxRisk(aiRisk, result.aiRisk);
      }
    }
    if (result.status === "ok") okCount += 1;
  }

  const changedPaths = new Set(packet.files.map((f) => f.path));
  const chunkByFile = new Map<string, string>();
  for (const chunk of packet.chunks) {
    for (const path of chunk.files) chunkByFile.set(path, chunk.mode);
  }
  const prevFingerprints = new Set(prevState.findings.map((f) => f.fingerprint));
  const incomingFiles = new Set(incoming.map((f) => f.file));
  const resolvedFingerprints = new Set(
    results
      .filter((r) => r.status === "ok")
      .flatMap((r) => r.resolutions ?? [])
      .filter((r) => r.resolved)
      .map((r) => r.fingerprint),
  );
  const unresolvedFingerprints = new Set(
    results
      .flatMap((r) => r.resolutions ?? [])
      .filter((r) => !r.resolved)
      .map((r) => r.fingerprint),
  );
  const fileByPath = new Map(packet.files.map((f) => [f.path, f]));
  // Written by the old two-stage reviewer: its findings carry no patch hash.
  const legacyState = prevState.stage1ReviewedSha !== undefined || prevState.stage2ReviewedSha !== undefined;

  const chunkByFileId = new Map<string, string>();
  for (const chunk of packet.chunks) {
    for (const path of chunk.files) chunkByFileId.set(path, chunk.id);
  }
  const chunkStatusForFile = (path: string) => {
    const chunkId = chunkByFileId.get(path);
    return chunkId ? resultByChunk.get(chunkId)?.status : undefined;
  };

  // Previous findings are handled by how their file was treated this run:
  // - absent from the diff (renamed/deleted): P0/P1 always survive; only a
  //   human [wontfix] removes them. P2s for absent files are dropped.
  // - verify_only: resolved only by an explicit ok resolution on a fully read,
  //   changed patch, with no other incoming finding for the file.
  // - full: an ok re-read supersedes the previous findings for that file,
  //   except a blocker the model answered `resolved:false`, one whose patch is
  //   unchanged (or the head is), and an unanswered one from the legacy state;
  //   failed/invalid/unread keeps them.
  // Silence outside an ok full re-read must not resolve a blocker.
  const keptPrev = prevState.findings.filter((f) => {
    const isBlocker = f.severity === "P0" || f.severity === "P1";
    if (!changedPaths.has(f.file)) return isBlocker;
    const mode = chunkByFile.get(f.file);
    const status = chunkStatusForFile(f.file);
    const truncated = fileByPath.get(f.file)?.truncated === true;
    if (mode === "full") {
      const sameHead = prevState.reviewedSha === packet.headSha;
      // Silence on an unchanged patch is not a fix; a legacy blocker needs an explicit answer.
      const unchanged = f.patchHash !== undefined && f.patchHash === fileByPath.get(f.file)?.patchHash;
      const unanswered = legacyState && f.patchHash === undefined && !resolvedFingerprints.has(f.fingerprint);
      return (
        status !== "ok" ||
        truncated ||
        (isBlocker && (sameHead || unchanged || unanswered || unresolvedFingerprints.has(f.fingerprint)))
      );
    }
    if (mode === "verify_only") {
      if (!isBlocker) return !(status === "ok" && !incomingFiles.has(f.file));
      const patchUnchanged = fileByPath.get(f.file)?.coveredBefore ?? false;
      const resolved =
        status === "ok" &&
        resolvedFingerprints.has(f.fingerprint) &&
        !unresolvedFingerprints.has(f.fingerprint) &&
        !incomingFiles.has(f.file) &&
        !patchUnchanged &&
        !truncated;
      return !resolved;
    }
    return true;
  });

  // A verify-only pass never introduces brand-new P2 findings (checked here per file,
  // unlike carryover files which are read as a normal full review).
  const filteredIncoming = incoming.filter(
    (f) => !(chunkByFile.get(f.file) === "verify_only" && f.severity === "P2" && !prevFingerprints.has(f.fingerprint)),
  );

  const { active: merged } = deduplicateFindings(keptPrev, filteredIncoming, dismissed, "full");
  const reported = new Set(filteredIncoming.map((f) => f.fingerprint));
  const active = merged.map((f) => {
    const patchHash = reported.has(f.fingerprint) ? fileByPath.get(f.file)?.patchHash : undefined;
    return patchHash ? { ...f, patchHash } : f;
  });
  return { active, incoming: filteredIncoming, aiRisk, droppedBlockers, dropped, okCount };
}

export interface ReviewEvaluation {
  nextState: ReviewState;
  outcome: ReviewOutcome;
  finalRisk: RiskLevel;
  uncoveredNow: string[];
  coverageComplete: boolean;
  droppedBlockers: number;
  okCount: number;
}

/**
 * Pure aggregation + decision, factored out of the GitHub I/O so re-run
 * scenarios can be unit-tested end to end.
 */
/**
 * State carried over when a run could not review anything (prepare failed, or
 * no packet at all): findings, coverage, per-file AI risk, rounds and
 * dismissals all survive; only the verdict becomes needs_human. Without
 * this, a failed run would wipe the state and the next clean re-run would
 * auto-merge over a forgotten P0.
 */
export function carriedOverState(prevState: ReviewState | null, dismissed: readonly string[]): ReviewState {
  if (!prevState) {
    return { ...createInitialState("high"), verdict: "needs_human" };
  }
  return {
    ...prevState,
    dismissedFingerprints: [...dismissed],
    verdict: "needs_human",
    updatedAt: new Date().toISOString(),
  };
}

export function evaluateReview(
  packet: PreparePacket,
  results: readonly ChunkResult[],
  prevState: ReviewState,
  fresh: { labels: readonly string[]; isDraft: boolean },
  dismissed: readonly string[],
): ReviewEvaluation {
  if (packet.error) {
    const nextState = carriedOverState(prevState, dismissed);
    const persistedAiRisk = Object.values(prevState.aiRiskByFile).reduce<RiskLevel | undefined>(
      (acc, level) => maxRisk(acc, level),
      undefined,
    );
    return {
      nextState,
      outcome: {
        verdict: "needs_human",
        autoMerge: false,
        addLabels: [LABEL_NEEDS_HUMAN],
        removeLabels: [LABEL_APPROVED],
        reasons: [`レビュー未完了: ${packet.error}`],
      },
      finalRisk: maxRisk(prevState.deterministicRisk, prevState.aiRisk, persistedAiRisk),
      uncoveredNow: packet.files.map((f) => f.path),
      coverageComplete: false,
      droppedBlockers: results.reduce((sum, r) => sum + r.droppedBlockers, 0),
      okCount: 0,
    };
  }

  const agg = aggregate(packet, results, prevState, [...dismissed]);

  // Cumulative coverage: previously covered patches that are still current, plus this run's `ok` files.
  const coverage: Record<string, string> = {};
  for (const file of packet.files) {
    if (file.coveredBefore) coverage[file.path] = file.patchHash;
  }
  for (const [path, hash] of newlyCoveredPaths(packet, results)) coverage[path] = hash;

  // A file with an open blocker keeps its last reviewed hash even when this run
  // did not cover the current patch (failed call, file briefly out of the diff).
  // Without it the next run reads the file in full mode, where a silent ok read
  // drops the blocker. A stale hash never counts as coverage of the new patch.
  for (const finding of agg.active) {
    const reviewed = prevState.coverage[finding.file];
    if (finding.severity !== "P2" && reviewed && !coverage[finding.file]) coverage[finding.file] = reviewed;
  }

  // Per-file AI risk persists: carry entries for files still in the diff, and
  // overwrite with this run's chunk judgement for files it actually read.
  const aiRiskByFile: Record<string, RiskLevel> = {};
  const changedPaths = new Set(packet.files.map((f) => f.path));
  for (const [path, level] of Object.entries(prevState.aiRiskByFile)) {
    if (changedPaths.has(path)) aiRiskByFile[path] = level;
  }
  const resultByChunk = new Map(results.map((r) => [r.chunkId, r]));
  for (const chunk of packet.chunks) {
    const result = resultByChunk.get(chunk.id);
    if (result && (result.status === "ok" || result.status === "invalid") && result.aiRisk) {
      const level = result.aiRisk as RiskLevel;
      for (const path of chunk.files) aiRiskByFile[path] = level;
    }
  }
  const persistedAiRisk = Object.values(aiRiskByFile).reduce<RiskLevel | undefined>(
    (acc, level) => maxRisk(acc, level),
    undefined,
  );

  // The deterministic Dependabot path is only for dependency manifests:
  // package-lock.json is already filtered out of `files`, so anything beyond
  // package.json here means non-dependency changes and goes to a human.
  const isDependabotPath =
    packet.isDependabot && !packet.isFork && packet.files.every((f) => f.path === "package.json");
  // A Dependabot PR whose package.json was never inspected (e.g. only the
  // lockfile changed, so there are no reviewable files) has no deterministic
  // semver verdict to rely on: never auto-merge it.
  const dependabotUninspected = isDependabotPath && packet.packageJsonInspected !== true && packet.files.length === 0;
  // package-lock.json is excluded from reviewable files, so nobody reads it.
  // Outside the Dependabot deterministic path, a lockfile change goes to a human.
  const lockfileHumanReview = !packet.isDependabot && packet.lockfileChanged === true;
  // Zero reviewable files (e.g. only package-lock.json changed) is NOT coverage:
  // there is nothing the model could have read, so only the Dependabot
  // deterministic path may proceed.
  const zeroReviewable = packet.files.length === 0;
  const uncoveredNow = isDependabotPath
    ? []
    : packet.files.filter((f) => coverage[f.path] !== f.patchHash).map((f) => f.path);
  const coverageComplete = isDependabotPath
    ? !dependabotUninspected
    : !zeroReviewable && uncoveredNow.length === 0 && !lockfileHumanReview;

  const allFailed = packet.chunks.length > 0 && agg.okCount === 0;
  const countedRound = agg.okCount > 0 || packet.mode === "deterministic_only";
  const reviewRound = countedRound ? prevState.reviewRound + 1 : prevState.reviewRound;
  const consecutiveAllFailed = allFailed ? prevState.consecutiveAllFailed + 1 : 0;

  const finalRisk = maxRisk(packet.deterministicRisk as RiskLevel, agg.aiRisk, persistedAiRisk);
  const nothingRead = packet.chunks.length > 0 && !results.some((r) => r.status === "ok" || r.status === "invalid");
  const blockerCount = agg.active.filter((f) => f.severity === "P0" || f.severity === "P1").length;
  // Dropped blockers persist per file+patchHash: adding other files in a new
  // commit does not clear them, and a clean re-read of the same content
  // cannot forget them; only a patch change to that file clears the record.
  const patchHashByPath = new Map(packet.files.map((f) => [f.path, f.patchHash]));
  const droppedBlockersByFile: Record<string, { patchHash: string; count: number }> = {};
  for (const [path, rec] of Object.entries(prevState.droppedBlockersByFile)) {
    // Absent paths (renamed/deleted files) keep their record too; it clears
    // only when the same path reappears with a different patch.
    if (!patchHashByPath.has(path) || patchHashByPath.get(path) === rec.patchHash) {
      droppedBlockersByFile[path] = { ...rec };
    }
  }
  for (const result of results) {
    if (result.droppedBlockers <= 0) continue;
    const chunk = packet.chunks.find((c) => c.id === result.chunkId);
    const attributed =
      result.droppedFiles && result.droppedFiles.length > 0 ? result.droppedFiles : (chunk?.files ?? []);
    const perFileThisRun = new Map<string, number>();
    for (const path of attributed) {
      if (patchHashByPath.has(path)) perFileThisRun.set(path, (perFileThisRun.get(path) ?? 0) + 1);
    }
    for (const [path, count] of perFileThisRun) {
      const patchHash = patchHashByPath.get(path) as string;
      const existing = droppedBlockersByFile[path];
      // Same patch as a carried record: the drop already counted there; a new
      // drop of the same content replaces (not adds to) the carried count.
      droppedBlockersByFile[path] = { patchHash, count: Math.max(existing?.count ?? 0, count) };
    }
  }
  const effectiveDroppedBlockers = Object.values(droppedBlockersByFile).reduce((s, r) => s + r.count, 0);
  // Persist at most MAX_PERSISTED_FINDINGS findings (blockers first). The rest
  // is kept as a count only and fixes the PR to human review (see outcome).
  const orderedActive = [
    ...agg.active.filter((f) => f.severity !== "P2"),
    ...agg.active.filter((f) => f.severity === "P2"),
  ];
  const persistedFindings = orderedActive.slice(0, MAX_PERSISTED_FINDINGS);
  const overflowFindingCount =
    Math.max(0, agg.active.length - persistedFindings.length) + (prevState.overflowFindingCount ?? 0);
  const outcome = decideReviewOutcome({
    finalRisk,
    blockerCount,
    droppedBlockers: effectiveDroppedBlockers,
    overflowCount: overflowFindingCount,
    uncoveredCount:
      dependabotUninspected || lockfileHumanReview || (zeroReviewable && !isDependabotPath)
        ? Math.max(uncoveredNow.length, 1)
        : uncoveredNow.length,
    coverageComplete,
    diffChars: packet.diffChars,
    baseIsDefaultBranch: packet.baseIsDefaultBranch,
    isDraft: fresh.isDraft,
    labels: fresh.labels,
  });

  const verdict =
    packet.mode === "cap_reached" && blockerCount > 0
      ? "cap_reached"
      : consecutiveAllFailed >= MAX_CONSECUTIVE_ALL_FAILED
        ? "needs_human"
        : outcome.verdict;

  const nextState: ReviewState = {
    ...prevState,
    deterministicRisk: packet.deterministicRisk as RiskLevel,
    aiRisk: persistedAiRisk ?? agg.aiRisk ?? prevState.aiRisk,
    aiRiskByFile,
    reviewedSha: nothingRead ? prevState.reviewedSha : packet.headSha,
    reviewRound,
    consecutiveAllFailed,
    coverage,
    findings: persistedFindings,
    droppedBlockersByFile,
    overflowFindingCount: overflowFindingCount > 0 ? overflowFindingCount : undefined,
    dismissedFingerprints: [...dismissed],
    verdict,
    updatedAt: new Date().toISOString(),
  };

  return {
    nextState,
    outcome,
    finalRisk,
    uncoveredNow,
    coverageComplete,
    droppedBlockers: effectiveDroppedBlockers,
    okCount: agg.okCount,
  };
}

function labelGuard(): void {
  const prNumber = Number(process.env.PR_NUMBER ?? "");
  const label = process.env.LABEL_NAME ?? "";
  if (!Number.isInteger(prNumber) || prNumber <= 0) return;
  // A base change invalidates the verdict: it was reached for another target branch.
  const baseChanged = process.env.BASE_CHANGED === "true";
  if (!baseChanged && label !== LABEL_DO_NOT_MERGE && label !== LABEL_PAUSED) return;
  const current = viewPr(prNumber).labels.map((l) => l.name);
  // A retarget leaves an auto-merge that a person enabled alone.
  if (baseChanged && !current.includes(LABEL_APPROVED)) return;
  if (autoMergeEnabled(prNumber)) disableOrReport(prNumber, current);
  const pr = viewPr(prNumber);
  const labels = pr.labels.map((l) => l.name);
  if (labels.includes(LABEL_APPROVED)) editLabels(prNumber, labels, [], [LABEL_APPROVED]);
  process.stdout.write(`label-guard: auto-merge disabled for ${baseChanged ? "base change" : label}\n`);
}

/**
 * A re-run of an already approved head may now find a blocker or fail: the
 * auto-merge this bot enabled earlier must not stay on. One a person enabled
 * without the bot's approval is left alone.
 */
function revokeOwnAutoMerge(
  prNumber: number,
  labels: readonly string[],
  prevState: ReviewState | null,
  nextState: ReviewState,
): void {
  if (!labels.includes(LABEL_APPROVED) && prevState?.verdict !== "approved" && !prevState?.autoMergeArmed) return;
  // Stays set if the disable throws, so the saved state asks the next run to try again.
  nextState.autoMergeArmed = true;
  disableOrReport(prNumber, labels);
  nextState.autoMergeArmed = false;
}

/**
 * One retry; if auto-merge still cannot be disabled, convert the PR to Draft
 * so an armed auto-merge cannot merge it. ai-review:approved stays as the
 * retry marker for the next run, and the error still fails the job.
 */
function disableOrReport(prNumber: number, labels: readonly string[]): void {
  try {
    disableAutoMerge(prNumber);
  } catch {
    try {
      disableAutoMerge(prNumber);
    } catch (error) {
      try {
        markDraft(prNumber);
      } catch {
        // Draft conversion failed too; fall through and report the disable error.
      }
      editLabels(prNumber, [...labels], [LABEL_NEEDS_HUMAN], []);
      throw error;
    }
  }
}

/**
 * The state comment exists but cannot be read, so earlier blockers are unknown.
 * Overwriting it would destroy them and let the next clean run merge.
 */
function holdForUnreadableState(prNumber: number, shadow: boolean): void {
  writeSummary([
    "## AI Review (publish)",
    "- 状態コメントを読み取れません。上書きせず、人レビューに回します。コメントを確認して削除すると再開します。",
  ]);
  if (shadow) return;
  const labels = viewPr(prNumber).labels.map((l) => l.name);
  // Whoever enabled it, it must not merge past blockers nobody can read.
  disableOrReport(prNumber, labels);
  editLabels(prNumber, labels, [LABEL_NEEDS_HUMAN], [LABEL_APPROVED]);
  throw new Error("The review state comment cannot be parsed.");
}

/** Last-resort comment when prepare never produced a packet (e.g. gh itself failed). */
function publishFallback(shadow: boolean): void {
  const prNumber = Number(process.env.PR_NUMBER ?? "");
  const lines = ["## AI Review (publish)", "- prepare の結果がありません（レビュー未完了）。"];
  if (shadow || !Number.isInteger(prNumber) || prNumber <= 0) {
    writeSummary(lines);
    return;
  }
  const repo = process.env.GITHUB_REPOSITORY ?? "sakamoto66/wiz-browser";
  const comments = fetchComments(repo, prNumber);
  const botComment = findBotStateComment(comments);
  const prevState = botComment ? parseStateFromComment(botComment.body) : null;
  if (botComment && !prevState) {
    holdForUnreadableState(prNumber, shadow);
    return;
  }
  const dismissed = [
    ...new Set([...(prevState?.dismissedFingerprints ?? []), ...collectDismissedFingerprints(comments)]),
  ];
  const state = carriedOverState(prevState, dismissed);
  const labels = viewPr(prNumber).labels.map((l) => l.name);
  // The comment is saved whether or not the revoke succeeds, and records which.
  try {
    revokeOwnAutoMerge(prNumber, labels, prevState, state);
  } finally {
    upsertComment(
      repo,
      prNumber,
      botComment?.id ?? null,
      renderReviewComment({
        state,
        deterministicReasons: ["prepare/analyze の結果がありません。レビュー未完了です。"],
        perspectives: [],
        verdictSummary: "人レビューが必要です（レビュー未完了）。",
      }),
    );
  }
  editLabels(prNumber, labels, [LABEL_NEEDS_HUMAN], [LABEL_APPROVED]);
  writeSummary(lines);
}

function publish(): void {
  const packet = readJson<PreparePacket>(workFile("prepare.json"));
  const resultsFile = readJson<ResultsFile>(workFile("results.json"));
  const results = resultsFile?.results ?? [];
  const shadow = process.env.REVIEW_MODE !== "live";

  if (!packet?.prNumber) {
    publishFallback(shadow);
    return;
  }

  if (packet.paused) {
    writeSummary(["## AI Review (publish)", `- ${LABEL_PAUSED}: レビューは停止中です。状態は変更しません。`]);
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
  const parsedState = botComment ? parseStateFromComment(botComment.body) : null;
  if (botComment && !parsedState) {
    holdForUnreadableState(packet.prNumber, shadow);
    return;
  }
  const prevState: ReviewState = parsedState ?? createInitialState(packet.deterministicRisk as RiskLevel);
  const dismissed = [...new Set([...prevState.dismissedFingerprints, ...collectDismissedFingerprints(comments)])];

  const freshLabels = fresh.labels.map((l) => l.name);
  // A base retarget during the review must not inherit the prepare-time verdict.
  const packetForEvaluation: PreparePacket = {
    ...packet,
    baseIsDefaultBranch: packet.baseIsDefaultBranch && fresh.baseRefName === packet.baseRefName,
  };
  const evaluation = evaluateReview(
    packetForEvaluation,
    results,
    prevState,
    { labels: freshLabels, isDraft: fresh.isDraft },
    dismissed,
  );
  const { nextState, outcome, finalRisk, uncoveredNow } = evaluation;
  const reviewRound = nextState.reviewRound;
  const consecutiveAllFailed = nextState.consecutiveAllFailed;

  const usageTotal = results.reduce(
    (acc, r) => ({
      prompt: acc.prompt + (r.usage?.promptTokens ?? 0),
      completion: acc.completion + (r.usage?.completionTokens ?? 0),
    }),
    { prompt: 0, completion: 0 },
  );
  const chunkLine = `chunks: ok=${evaluation.okCount} / total=${packet.chunks.length}（failed=${results.filter((r) => r.status === "failed").length}, invalid=${results.filter((r) => r.status === "invalid").length}） / tokens prompt=${usageTotal.prompt} completion=${usageTotal.completion}`;

  const reasonsText = outcome.reasons.length > 0 ? outcome.reasons.join(" / ") : "全条件を満たす";
  const findingLines =
    nextState.findings.length === 0
      ? ["- findings: （なし）"]
      : nextState.findings.slice(0, 40).map((f) => `- findings: **[${f.severity}]** \`${f.file}\` ${f.summary}`);
  const perspectiveLines = results.flatMap((r) =>
    r.perspectivesChecked.map((c) => `- perspectivesChecked[${r.chunkId}/${c.perspective}]: ${c.note}`),
  );
  writeSummary([
    "## AI Review",
    shadow ? "- mode: shadow（コメント・ラベル・自動マージは行いません）" : "- mode: live",
    `- deterministic risk: \`${packet.deterministicRisk}\` / final risk: \`${finalRisk}\``,
    `- verdict(autoMerge=${outcome.autoMerge}): \`${outcome.verdict}\` — ${reasonsText}`,
    `- ${chunkLine}`,
    `- droppedBlockers=${evaluation.droppedBlockers} uncovered=${uncoveredNow.length}`,
    ...findingLines,
    ...perspectiveLines,
    ...(packet.error ? [`- prepare error: ${packet.error}`] : []),
    ...results.filter((r) => r.error).map((r) => `- chunk ${r.chunkId} ${r.status}: ${r.error}`),
  ]);

  if (shadow) {
    process.stdout.write(
      `publish (shadow): verdict=${outcome.verdict} autoMerge=${outcome.autoMerge} reasons=${reasonsText}\n`,
    );
    return;
  }

  // The comment (and the state in it) is saved even when a merge/label call
  // fails; the failure is rethrown afterwards so the job still turns red.
  let note = "";
  let sideEffectError: unknown;
  try {
    if (outcome.autoMerge) {
      // Re-read labels/head immediately before enabling: anything changed mid-review cancels it.
      const recheck = viewPr(packet.prNumber);
      const recheckLabels = recheck.labels.map((l) => l.name);
      if (
        !autoMergeStillEligible({
          expectedHeadSha: packet.headSha,
          headSha: recheck.headRefOid,
          labels: recheckLabels,
          expectedBaseRefName: packet.baseRefName,
          baseRefName: recheck.baseRefName,
        })
      ) {
        note =
          "自動マージ対象でしたが、有効化直前の再確認でラベル・head・base が変化していたため有効化しませんでした。";
        nextState.verdict = "needs_human";
        revokeOwnAutoMerge(packet.prNumber, recheckLabels, prevState, nextState);
        editLabels(packet.prNumber, recheckLabels, [LABEL_NEEDS_HUMAN], [LABEL_APPROVED]);
      } else {
        // Recorded before the call: whatever fails afterwards, a later run knows to turn it off.
        nextState.autoMergeArmed = true;
        const result = enableAutoMerge(packet.prNumber, packet.headSha);
        note = result.note;
        // A guard label added between the re-read and the enable finds nothing for label-guard to disable.
        const after = result.enabled ? viewPr(packet.prNumber).labels.map((l) => l.name) : recheckLabels;
        if (result.enabled && (after.includes(LABEL_DO_NOT_MERGE) || after.includes(LABEL_PAUSED))) {
          nextState.verdict = "needs_human";
          disableOrReport(packet.prNumber, after);
          nextState.autoMergeArmed = false;
          note = "有効化の直後に停止ラベルが付いたため、自動マージを解除しました。";
          editLabels(packet.prNumber, after, [LABEL_NEEDS_HUMAN], [LABEL_APPROVED]);
        } else if (result.enabled) {
          editLabels(packet.prNumber, after, outcome.addLabels, outcome.removeLabels);
        } else {
          // Never leave ai-review:approved, or an earlier auto-merge of this bot, behind when enabling failed.
          nextState.verdict = "needs_human";
          nextState.autoMergeArmed = prevState.autoMergeArmed;
          revokeOwnAutoMerge(packet.prNumber, recheckLabels, prevState, nextState);
          editLabels(packet.prNumber, recheckLabels, [LABEL_NEEDS_HUMAN], [LABEL_APPROVED]);
        }
      }
    } else {
      note =
        consecutiveAllFailed >= MAX_CONSECUTIVE_ALL_FAILED
          ? `AI レビューが ${MAX_CONSECUTIVE_ALL_FAILED} 回連続で全滅したため人へ引き継ぎました（${reasonsText}）。`
          : `人レビューが必要です（${reasonsText}）。`;
      revokeOwnAutoMerge(packet.prNumber, freshLabels, prevState, nextState);
      editLabels(packet.prNumber, freshLabels, outcome.addLabels, outcome.removeLabels);
    }
  } catch (error) {
    sideEffectError = error;
    note = `${note}\n\nラベルまたは自動マージの操作に失敗しました。人が確認してください: ${(error instanceof Error ? error.message : String(error)).slice(0, 180)}`;
  }

  const summaryText = [
    `モード: \`${packet.mode}\` / ラウンド: ${reviewRound}`,
    chunkLine,
    evaluation.droppedBlockers > 0 ? `捨てられた P0/P1 指摘: ${evaluation.droppedBlockers} 件（自動マージ不可）` : "",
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
  if (sideEffectError) throw sideEffectError;
}

const command = process.argv[2];
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  if (command === "publish") publish();
  else if (command === "label-guard") labelGuard();
  else throw new Error("Usage: publish.ts publish|label-guard");
}
