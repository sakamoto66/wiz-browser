/**
 * Zero-token precheck script for Stage 2 Orca Bot automation (`orca automations create --precheck`).
 * Exits 0 and prints PR numbers needing Stage 2 review; exits 1 when idle so Orca skips with 0 tokens consumed.
 */

import { execFileSync } from "node:child_process";
import {
  canStartStage2,
  createInitialState,
  findLegacyStateComment,
  LABEL_DEEP_NEEDED,
  LABEL_PAUSED,
  parseStateFromComment,
} from "./state.ts";

interface GhOpenPr {
  number: number;
  title: string;
  headRefOid: string;
  isDraft: boolean;
  updatedAt: string;
  labels: { name: string }[];
}

interface GhComment {
  id: number;
  body: string;
  user?: { login?: string } | null;
  author_association?: string;
}

// Longer than a Stage 1 run (about 7 minutes, 15 at most for the agent).
const FAILOVER_GRACE_MS = 20 * 60 * 1000;

function gh(args: string[]): string {
  return execFileSync("gh", args, { encoding: "utf8" }).trim();
}

function main(): void {
  const dryRun = process.argv.includes("--dry-run");
  const repo = process.env.GITHUB_REPOSITORY ?? "sakamoto66/wiz-browser";
  const raw = gh([
    "pr",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    "--limit",
    "1000",
    "--json",
    "number,title,headRefOid,isDraft,updatedAt,labels",
  ]);
  const prs = JSON.parse(raw) as GhOpenPr[];
  const now = Date.now();
  const pending: { number: number; title: string; mode: string; reason: string }[] = [];

  for (const pr of prs) {
    if (pr.isDraft) continue;
    const labels = pr.labels.map((l) => l.name);
    if (labels.includes(LABEL_PAUSED)) continue;

    const commentsRaw = gh(["api", `repos/${repo}/issues/${pr.number}/comments`, "--paginate"]);
    const comments = JSON.parse(commentsRaw) as GhComment[];
    const reviewComment = findLegacyStateComment(comments);
    const state = reviewComment
      ? (parseStateFromComment(reviewComment.body) ?? createInitialState("medium"))
      : createInitialState("medium");

    const hasDeepLabel = labels.includes(LABEL_DEEP_NEEDED);
    const stage1DoneForHead = state.stage1ReviewedSha === pr.headRefOid;
    const ageMs = now - Date.parse(pr.updatedAt);

    // Wait briefly if Stage 1 GHA is still running on a brand-new commit without the deep-needed label.
    if (!hasDeepLabel && !stage1DoneForHead && ageMs < FAILOVER_GRACE_MS) {
      continue;
    }

    const gate = canStartStage2(state, pr.headRefOid, labels);
    if (!gate.allow) continue;

    pending.push({
      number: pr.number,
      title: pr.title,
      mode: gate.mode,
      reason: hasDeepLabel ? `label ${LABEL_DEEP_NEEDED}` : gate.reason,
    });
  }

  if (pending.length === 0) {
    if (dryRun) process.stdout.write("No PRs pending Stage 2 review.\n");
    process.exit(dryRun ? 0 : 1);
  }

  process.stdout.write(`${JSON.stringify(pending, null, 2)}\n`);
  process.exit(0);
}

main();
