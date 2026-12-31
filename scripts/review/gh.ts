/** Small `gh` CLI helpers shared by the review steps. All output is data; nothing here executes PR code. */

import { execFileSync } from "node:child_process";

export interface GhPrView {
  number: number;
  author: { login: string };
  headRefOid: string;
  headRefName?: string;
  baseRefName: string;
  baseRefOid?: string;
  isDraft: boolean;
  labels: { name: string }[];
  autoMergeRequest?: unknown;
}

export interface GhComment {
  id: number;
  body: string;
  author_association?: string;
  user?: { login?: string } | null;
}

/** A large PR file list exceeds the 1 MiB default and kills the step with ENOBUFS. */
const GH_MAX_BUFFER = 256 * 1024 * 1024;

export function gh(args: string[]): string {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: GH_MAX_BUFFER }).trim();
}

export function ghJson<T>(args: string[]): T {
  return JSON.parse(gh(args)) as T;
}

export function viewPr(prNumber: number): GhPrView {
  return ghJson<GhPrView>([
    "pr",
    "view",
    String(prNumber),
    "--json",
    "number,author,headRefOid,headRefName,baseRefName,baseRefOid,isDraft,labels,autoMergeRequest",
  ]);
}

export function fetchComments(repo: string, prNumber: number): GhComment[] {
  return ghJson<GhComment[]>(["api", `repos/${repo}/issues/${prNumber}/comments`, "--paginate"]);
}

export function editLabels(prNumber: number, existing: string[], add: string[], remove: string[]): void {
  const toAdd = add.filter((l) => !existing.includes(l));
  const toRemove = remove.filter((l) => existing.includes(l));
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

export function upsertComment(repo: string, prNumber: number, existingId: number | null, body: string): void {
  const target = existingId
    ? ["PATCH", `repos/${repo}/issues/comments/${existingId}`]
    : ["POST", `repos/${repo}/issues/${prNumber}/comments`];
  // Through stdin: a long Japanese body exceeds the OS limit for one argument (E2BIG).
  execFileSync("gh", ["api", "-X", ...target, "--input", "-"], {
    input: JSON.stringify({ body }),
    stdio: ["pipe", "inherit", "inherit"],
  });
}

export function autoMergeEnabled(prNumber: number): boolean {
  return (
    gh(["pr", "view", String(prNumber), "--json", "autoMergeRequest", "--jq", ".autoMergeRequest != null"]) === "true"
  );
}

export function disableAutoMerge(prNumber: number): void {
  // Checked first so that a failure to disable is an error, not mistaken for "was not enabled".
  if (autoMergeEnabled(prNumber)) {
    gh(["pr", "merge", String(prNumber), "--disable-auto"]);
  }
}

/** Converts the PR back to Draft, which stops any armed auto-merge from merging. */
export function markDraft(prNumber: number): void {
  gh(["pr", "ready", String(prNumber), "--undo"]);
}

/** Enables auto-merge pinned to the reviewed commit. Never throws; caller must check `enabled`. */
export function enableAutoMerge(prNumber: number, headSha: string): { enabled: boolean; note: string } {
  try {
    execFileSync("gh", ["pr", "merge", String(prNumber), "--auto", "--merge", "--match-head-commit", headSha], {
      stdio: "pipe",
      maxBuffer: GH_MAX_BUFFER,
    });
    return {
      enabled: true,
      note: "GitHub Auto-Merge (`--merge`) を有効化しました。すべての必須チェック通過後に自動マージされます。",
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      enabled: false,
      note: `自動マージ対象ですが、GitHub Auto-Merge の有効化に失敗しました: ${msg.slice(0, 180)}`,
    };
  }
}
