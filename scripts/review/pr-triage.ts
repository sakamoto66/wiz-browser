/**
 * Deterministic PR triage CLI for GitHub Actions (and local --dry-run testing).
 * Classifies risk from git diff, syncs risk:* labels, and updates the single review summary comment.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { classifyPrRisk, type FileDiff } from "./risk.ts";
import { createInitialState, parseStateFromComment, REVIEW_COMMENT_MARKER, renderReviewComment } from "./state.ts";

interface GhPrInfo {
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

function collectLocalFiles(baseRef: string): FileDiff[] {
  const statusOut = git(["diff", "--name-status", "--no-renames", `${baseRef}...HEAD`]).trim();
  if (!statusOut) return [];
  const numstatOut = git(["diff", "--numstat", "--no-renames", `${baseRef}...HEAD`]).trim();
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
        ? gitOptional(["diff", "--unified=0", `${baseRef}...HEAD`, "--", filePath])
        : undefined;
    files.push({ path: filePath, status, additions: c.additions, deletions: c.deletions, patch });
  }
  return files;
}

function findReviewComment(repo: string, prNumber: number): GhComment | null {
  const raw = gh(["api", `repos/${repo}/issues/${prNumber}/comments`, "--paginate"]);
  const comments = JSON.parse(raw) as GhComment[];
  return comments.find((c) => c.body.includes(REVIEW_COMMENT_MARKER)) ?? null;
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

function syncRiskLabels(prNumber: number, risk: "low" | "medium" | "high", existing: string[]): void {
  const riskLabels = ["risk:low", "risk:medium", "risk:high"];
  const targetRiskLabel = `risk:${risk}`;
  const toRemove = riskLabels.filter((l) => l !== targetRiskLabel && existing.includes(l));
  const toAdd: string[] = [];
  if (!existing.includes(targetRiskLabel)) toAdd.push(targetRiskLabel);

  if (toRemove.length > 0) {
    execFileSync("gh", ["pr", "edit", String(prNumber), ...toRemove.flatMap((l) => ["--remove-label", l])], {
      stdio: "inherit",
    });
  }
  if (toAdd.length > 0) {
    execFileSync("gh", ["pr", "edit", String(prNumber), ...toAdd.flatMap((l) => ["--add-label", l])], {
      stdio: "inherit",
    });
  }
}

function main(): void {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const prArgIndex = args.indexOf("--pr");
  const prNumber = prArgIndex >= 0 ? Number(args[prArgIndex + 1]) : Number(process.env.PR_NUMBER ?? "");
  const repo = process.env.GITHUB_REPOSITORY ?? "sakamoto66/wiz-browser";

  if (dryRun || !Number.isInteger(prNumber) || prNumber <= 0) {
    const baseRef = process.env.BASE_REF ?? "origin/main";
    const resolvedBase = gitOptional(["rev-parse", "--verify", baseRef]) ? baseRef : "main";
    const files = collectLocalFiles(resolvedBase);
    const result = classifyPrRisk({
      author: process.env.PR_AUTHOR ?? "sakamoto66",
      files,
      packageJsonBefore: gitOptional(["show", `${resolvedBase}:package.json`]),
      packageJsonAfter: gitOptional(["show", "HEAD:package.json"]),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  const pr = JSON.parse(
    gh(["pr", "view", String(prNumber), "--json", "number,author,headRefOid,baseRefName,isDraft,labels"]),
  ) as GhPrInfo;

  const baseRef = `origin/${pr.baseRefName}`;
  const files = collectLocalFiles(baseRef);
  const result = classifyPrRisk({
    author: pr.author.login,
    files,
    packageJsonBefore: gitOptional(["show", `${baseRef}:package.json`]),
    packageJsonAfter: gitOptional(["show", "HEAD:package.json"]),
  });

  const existingLabels = pr.labels.map((l) => l.name);
  // ai-review:deep-needed is added by Stage 1, so that Stage 2 does not start while Stage 1 is still running.
  syncRiskLabels(pr.number, result.risk, existingLabels);

  const existingComment = findReviewComment(repo, pr.number);
  const prevState = existingComment ? parseStateFromComment(existingComment.body) : null;
  const nextState = {
    ...(prevState ?? createInitialState(result.risk)),
    deterministicRisk: result.risk,
    needsStage2: result.needsStage2 || Boolean(prevState?.needsStage2),
    updatedAt: new Date().toISOString(),
  };

  const commentBody = renderReviewComment({
    state: nextState,
    deterministicReasons: result.reasons,
    perspectives: result.perspectives,
  });
  upsertReviewComment(repo, pr.number, existingComment?.id ?? null, commentBody);

  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    appendFileSync(
      summaryPath,
      [
        "## Deterministic PR Risk Triage",
        `- Risk: \`${result.risk}\``,
        `- Perspectives: ${result.perspectives.map((p) => `\`${p}\``).join(", ")}`,
        `- Needs Stage 2 (Orca Bot): \`${result.needsStage2}\``,
        ...result.reasons.map((r) => `- Reason: ${r}`),
        "",
      ].join("\n"),
    );
  }

  const outputPath = process.env.GITHUB_OUTPUT;
  if (outputPath) {
    appendFileSync(
      outputPath,
      `risk=${result.risk}\nneeds_stage2=${result.needsStage2}\nperspectives=${result.perspectives.join(",")}\n`,
    );
  }
}

main();
