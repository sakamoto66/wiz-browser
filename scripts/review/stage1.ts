/**
 * Deterministic side of the Stage 1 review run by `.github/workflows/pi-review.md`.
 * `gate` decides before the agent whether to review and what it needs to know.
 * `publish` turns the agent's findings into the review comment, labels and auto-merge.
 * Both run from a base-branch checkout, with the PR head fetched but never checked out.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { sanitizeFindings, sanitizeRisk } from "./findings.ts";
import { decideStage1Outcome } from "./outcome.ts";
import { classifyPrRisk, type FileDiff, maxRisk, type RiskResult } from "./risk.ts";
import {
  canStartStage1,
  createInitialState,
  deduplicateFindings,
  LABEL_APPROVED,
  LABEL_NEEDS_HUMAN,
  parseStateFromComment,
  REVIEW_COMMENT_MARKER,
  type ReviewFinding,
  type ReviewState,
  renderReviewComment,
  type Stage1GateResult,
} from "./state.ts";

interface GhPrView {
  number: number;
  author: { login: string };
  headRefOid: string;
  baseRefName: string;
  isDraft: boolean;
  labels: { name: string }[];
}

interface GhComment {
  id: number;
  body: string;
}

/** Left out of what the model reads. */
const GENERATED_PATHS = [":!package-lock.json", ":!.github/workflows/*.lock.yml"];

function gh(args: string[]): string {
  return execFileSync("gh", args, { encoding: "utf8" }).trim();
}

/** A large PR diff exceeds the 1 MiB default and kills git with ENOBUFS. */
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

function git(args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: GIT_MAX_BUFFER });
}

function gitOptional(args: string[]): string | undefined {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
}

function collectFiles(range: string): FileDiff[] {
  const statusOut = git(["diff", "--name-status", "--no-renames", range]).trim();
  if (!statusOut) return [];
  const numstatOut = git(["diff", "--numstat", "--no-renames", range]).trim();
  const counts = new Map<string, { additions: number; deletions: number }>();
  for (const line of numstatOut.split("\n")) {
    if (!line) continue;
    const [add, del, filePath] = line.split("\t");
    if (!filePath) continue;
    counts.set(filePath, {
      additions: add === "-" ? 0 : Number(add),
      deletions: del === "-" ? 0 : Number(del),
    });
  }
  const files: FileDiff[] = [];
  for (const line of statusOut.split("\n")) {
    if (!line) continue;
    const [code, filePath] = line.split("\t");
    if (!filePath) continue;
    const status: FileDiff["status"] =
      code === "A" ? "added" : code === "D" ? "removed" : code?.startsWith("R") ? "renamed" : "modified";
    const c = counts.get(filePath) ?? { additions: 0, deletions: 0 };
    const patch =
      filePath.endsWith(".test.ts") || filePath.endsWith(".ts")
        ? gitOptional(["diff", "--unified=0", range, "--", filePath])
        : undefined;
    files.push({ path: filePath, status, additions: c.additions, deletions: c.deletions, patch });
  }
  return files;
}

function collectDismissedFingerprints(comments: GhComment[]): string[] {
  const dismissed = new Set<string>();
  for (const comment of comments) {
    if (comment.body.includes(REVIEW_COMMENT_MARKER)) continue;
    for (const match of comment.body.matchAll(/\[wontfix\]\s+([a-zA-Z0-9_.:/-]+)/gi)) {
      dismissed.add(match[1]);
    }
  }
  return [...dismissed];
}

function editLabels(prNumber: number, existing: string[], add: string[], remove: string[]): void {
  const toAdd = add.filter((l) => !existing.includes(l));
  const toRemove = remove.filter((l) => existing.includes(l));
  if (toAdd.length > 0) {
    execFileSync("gh", ["pr", "edit", String(prNumber), ...toAdd.flatMap((l) => ["--add-label", l])], {
      stdio: "inherit",
    });
  }
  if (toRemove.length > 0) {
    execFileSync("gh", ["pr", "edit", String(prNumber), ...toRemove.flatMap((l) => ["--remove-label", l])], {
      stdio: "inherit",
    });
  }
}

function upsertReviewComment(repo: string, prNumber: number, existingId: number | null, body: string): void {
  if (existingId) {
    execFileSync("gh", ["api", "-X", "PATCH", `repos/${repo}/issues/comments/${existingId}`, "-f", `body=${body}`], {
      stdio: "inherit",
    });
  } else {
    execFileSync("gh", ["api", "-X", "POST", `repos/${repo}/issues/${prNumber}/comments`, "-f", `body=${body}`], {
      stdio: "inherit",
    });
  }
}

interface SubmitReview {
  type: string;
  ai_risk?: unknown;
  summary?: unknown;
  findings?: unknown;
}

interface Stage1Context {
  repo: string;
  pr: GhPrView;
  labels: string[];
  risk: RiskResult;
  comments: GhComment[];
  existingCommentId: number | null;
  state: ReviewState;
  dismissed: string[];
  gate: Stage1GateResult;
  range: string;
}

/** Null when there is nothing to do for this run's commit. */
function loadContext(): Stage1Context | null {
  const prNumber = Number(process.env.PR_NUMBER);
  const headSha = process.env.HEAD_SHA ?? "";
  const repo = process.env.GITHUB_REPOSITORY ?? "sakamoto66/wiz-browser";
  if (!Number.isInteger(prNumber) || prNumber <= 0 || !headSha) throw new Error("PR_NUMBER and HEAD_SHA are required.");

  const pr = JSON.parse(
    gh(["pr", "view", String(prNumber), "--json", "number,author,headRefOid,baseRefName,isDraft,labels"]),
  ) as GhPrView;
  if (pr.headRefOid !== headSha) {
    process.stdout.write(`Stage 1 skipped: ${headSha} is no longer the head; the newer run reviews it.\n`);
    return null;
  }
  const labels = pr.labels.map((l) => l.name);
  const baseRef = `origin/${pr.baseRefName}`;
  const range = `${baseRef}...${headSha}`;
  const risk = classifyPrRisk({
    author: pr.author.login,
    files: collectFiles(range),
    packageJsonBefore: gitOptional(["show", `${baseRef}:package.json`]),
    packageJsonAfter: gitOptional(["show", `${headSha}:package.json`]),
  });
  const comments = JSON.parse(gh(["api", `repos/${repo}/issues/${pr.number}/comments`, "--paginate"])) as GhComment[];
  const existing = comments.find((c) => c.body.includes(REVIEW_COMMENT_MARKER));
  const state = (existing && parseStateFromComment(existing.body)) || createInitialState(risk.risk);
  state.deterministicRisk = risk.risk;
  const gate = canStartStage1(state, headSha, labels, gitOptional(["log", "-1", "--pretty=%B", headSha]) ?? "");
  if (!gate.allow) {
    process.stdout.write(`Stage 1 skipped: ${gate.reason}\n`);
    return null;
  }
  const dismissed = [...new Set([...state.dismissedFingerprints, ...collectDismissedFingerprints(comments)])];
  return {
    repo,
    pr,
    labels,
    risk,
    comments,
    existingCommentId: existing?.id ?? null,
    state,
    dismissed,
    gate,
    range,
  };
}

function writeOutput(name: string, value: string): void {
  const path = process.env.GITHUB_OUTPUT;
  if (path) appendFileSync(path, `${name}<<__STAGE1__\n${value}\n__STAGE1__\n`);
  else process.stdout.write(`${name}=${value}\n`);
}

function gatePr(): void {
  const context = loadContext();
  writeOutput("review", String(context !== null));
  if (!context) return;
  const known = [...context.state.findings.map((f) => f.fingerprint), ...context.dismissed];
  writeOutput(
    "context",
    [
      `Review mode: ${context.gate.mode}`,
      `Risk decided by script: ${context.risk.risk}`,
      `Signals: ${context.risk.reasons.join("; ")}`,
      `Perspectives to review: ${context.risk.perspectives.join(", ")}`,
      `Already reported or dismissed fingerprints (do not repeat): ${known.join(", ") || "none"}`,
    ].join("\n"),
  );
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

function disableAutoMerge(prNumber: number): void {
  // Checked first so that a failure to disable is an error, not mistaken for "was not enabled".
  if (
    gh(["pr", "view", String(prNumber), "--json", "autoMergeRequest", "--jq", ".autoMergeRequest != null"]) === "true"
  ) {
    gh(["pr", "merge", String(prNumber), "--disable-auto"]);
  }
}

function enableAutoMerge(prNumber: number, headSha: string): string {
  try {
    execFileSync("gh", ["pr", "merge", String(prNumber), "--auto", "--merge", "--match-head-commit", headSha], {
      stdio: "pipe",
    });
    return "GitHub Auto-Merge (`--merge`) を有効化しました。すべての必須チェック通過後に自動マージされます。";
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return `自動マージ対象ですが、GitHub Auto-Merge の有効化に失敗しました: ${msg.slice(0, 180)}`;
  }
}

function publish(): void {
  const output = JSON.parse(readFileSync(process.env.GH_AW_AGENT_OUTPUT ?? "", "utf8")) as { items?: SubmitReview[] };
  const review = output.items?.find((item) => item.type === "submit_review");
  if (!review) throw new Error("The agent did not call submit_review.");
  const context = loadContext();
  if (!context) return;
  const { pr, labels, state, dismissed, gate } = context;

  const aiRisk = sanitizeRisk(review.ai_risk);
  const findings = parseFindings(review.findings);
  const { active } = deduplicateFindings(state.findings, findings ?? [], dismissed, "full");
  const stage2Done = state.stage2ReviewedSha === pr.headRefOid;
  const blockerCount = active.filter((f) => f.severity === "P0" || f.severity === "P1").length;
  const outcome = decideStage1Outcome({
    mode: gate.mode,
    risk: maxRisk(context.risk.risk, aiRisk, state.stage2AiRisk),
    blockerCount,
    diffChars: git(["diff", "--no-color", context.range, "--", ".", ...GENERATED_PATHS]).length,
    findingsReadable: findings !== null,
    isDraft: pr.isDraft,
    labels,
  });

  const stage2Verdict = outcome.autoMerge ? state.verdict : "needs_human";
  const nextState: ReviewState = {
    ...state,
    stage1AiRisk: aiRisk,
    stage1ReviewedSha: pr.headRefOid,
    needsStage2: stage2Done ? state.needsStage2 : outcome.needsStage2,
    findings: active,
    dismissedFingerprints: dismissed,
    reviewRound: gate.mode === "gha_full" ? state.reviewRound + 1 : state.reviewRound,
    verdict: stage2Done ? stage2Verdict : outcome.verdict,
    updatedAt: new Date().toISOString(),
  };

  // Stage 2 has already decided this commit: keep its decision only if Stage 1 would auto-merge too.
  let note = "Stage 2 が同じコミットを判定済みのため、ラベルと自動マージは変更していません。";
  if (stage2Done && !outcome.autoMerge) {
    disableAutoMerge(pr.number);
    editLabels(pr.number, labels, [LABEL_NEEDS_HUMAN], [LABEL_APPROVED]);
    note = `Stage 2 の判定後の Stage 1 が自動マージできないと判定したため、承認と自動マージを取り消しました（${outcome.reasons.join(" / ")}）。`;
  } else if (!stage2Done) {
    editLabels(pr.number, labels, outcome.addLabels, outcome.removeLabels);
    if (outcome.autoMerge) note = enableAutoMerge(pr.number, pr.headRefOid);
    else if (outcome.needsStage2) note = `Stage 2（Orca Bot）へ引き継ぎました（${outcome.reasons.join(" / ")}）。`;
    else note = `人レビューが必要です（${outcome.reasons.join(" / ")}）。`;
  }
  const unreadable = findings === null ? "\n\n指摘の JSON を読み取れませんでした。指摘なしではありません。" : "";
  upsertReviewComment(
    context.repo,
    pr.number,
    context.existingCommentId,
    renderReviewComment({
      state: nextState,
      deterministicReasons: context.risk.reasons,
      perspectives: context.risk.perspectives,
      stage1Summary: `モード: \`${gate.mode}\` / AI 判定リスク: \`${aiRisk}\`\n\n${String(review.summary ?? "")}${unreadable}`,
      verdictSummary: note,
    }),
  );
}

const command = process.argv[2];
if (command === "gate") gatePr();
else if (command === "publish") publish();
else throw new Error("Usage: stage1.ts gate|publish");
