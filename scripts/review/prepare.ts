/**
 * prepare step: deterministically assembles what the model may read.
 * Runs against the default-branch checkout only; the PR head is never
 * checked out or executed — files, patches and contents come from the API
 * as data. Never throws on data problems: failures become an empty packet
 * with a reason, and publish still posts the management comment.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fetchComments, gh, ghJson, viewPr } from "./gh.ts";
import { classifyPrRisk, type FileDiff, type ReviewPerspective, selectPerspectivesForFiles } from "./risk.ts";
import {
  collectDismissedFingerprints,
  createInitialState,
  findBotStateComment,
  LABEL_PAUSED,
  MAX_REVIEW_ROUNDS,
  parseStateFromComment,
  type ReviewState,
} from "./state.ts";

export const CHUNK_CHAR_LIMIT = 20_000;
export const MAX_CHUNKS = 10;
const PER_FILE_MATERIAL_LIMIT = 12_000;
const GENERATED_EXACT = new Set(["package-lock.json"]);

export type ChunkMode = "full" | "verify_only";

/** A previous round's unresolved P0/P1, handed to the chunk re-reading its file as untrusted data. */
export interface PriorFinding {
  fingerprint: string;
  file: string;
  line?: number;
  severity: string;
  summary: string;
  failureScenario: string;
}

export interface ReviewChunk {
  id: string;
  mode: ChunkMode;
  files: string[];
  perspectives: ReviewPerspective[];
  invariants: string[];
  priorFindings?: PriorFinding[];
  material: string;
}

export interface ChangedFileMaterial {
  path: string;
  status: FileDiff["status"];
  additions: number;
  deletions: number;
  patchHash: string;
  /** The patch (or a slice of it) was too large to be fully read. */
  truncated: boolean;
  coveredBefore: boolean;
}

export type PacketMode = "full" | "verify_only" | "cap_reached" | "deterministic_only";

export interface PreparePacket {
  prNumber: number;
  repo: string;
  headSha: string;
  baseSha: string;
  baseRefName: string;
  baseIsDefaultBranch: boolean;
  author: string;
  isFork: boolean;
  isDependabot: boolean;
  aiEnabled: boolean;
  mode: PacketMode;
  deterministicRisk: string;
  deterministicReasons: string[];
  /** package.json was among the changed files, so semver risk was actually inspected. */
  packageJsonInspected?: boolean;
  /** package-lock.json changed (it is otherwise excluded from reviewable files). */
  lockfileChanged?: boolean;
  perspectives: ReviewPerspective[];
  diffChars: number;
  files: ChangedFileMaterial[];
  chunks: ReviewChunk[];
  uncovered: string[];
  reviewRound: number;
  previousCoverage: Record<string, string>;
  previousBlockerFiles: string[];
  /** ai-review:paused is on the PR now: publish writes only the job summary. */
  paused?: boolean;
  error?: string;
}

export function reviewWorkdir(): string {
  return process.env.AI_REVIEW_WORKDIR ?? ".ai-review-work";
}

export function workFile(name: string): string {
  return join(reviewWorkdir(), name);
}

export function patchHashOf(patch: string | undefined, status: string, path: string): string {
  return createHash("sha256")
    .update(patch ?? `${status}:${path}`)
    .digest("hex")
    .slice(0, 16);
}

interface InvariantRule {
  match: (path: string, patchText: string) => boolean;
  lines: string[];
}

const INVARIANT_RULES: InvariantRule[] = [
  {
    match: (p) => p.startsWith("src/browser/"),
    lines: [
      "ブラウザへの変更操作はリトライしない（結果不明時は MutationUncertain で即停止）",
      "操作直前の鮮度確認（StalePage）を経由する",
      "ページ入力は Browser.act を経由する（迂回路を作らない）",
    ],
  },
  {
    match: (_p, text) => text.includes("fn.toString()") || /\.toString\(\)/.test(text),
    lines: ["fn.toString() でページ注入する関数に外部変数・クロージャを参照させない"],
  },
  {
    match: (p) => p.startsWith("src/storage/") || p === "src/storage/auth.ts",
    lines: ["保存プロファイル（profile）と保存ログイン（auth）を同時に使わない。ログイン状態を外部に漏らさない"],
  },
  {
    match: (p) => p === "src/mcp/schemas.ts",
    lines: ["src/mcp/schemas.ts は公開 MCP 契約。破壊的変更は docs/reference/tools の追従とセットで検証する"],
  },
  {
    match: (p) => p === "vitest.config.ts" || p === "tests/setup.ts" || p === "src/policies/jev-client.ts",
    lines: ["テストの3層 Jev 遮断（vitest.config.ts / tests/setup.ts / JevPolicy）を弱めない"],
  },
  {
    match: (p) => p.startsWith("tests/golden/"),
    lines: ["tests/golden/** の基準出力は、失敗に合わせて緩和しない。変更は意図の明示が必須"],
  },
  {
    match: (p) => p.startsWith("src/agent/") || p.startsWith("src/service/"),
    lines: ["ホスト/Jevへの送信テキスト・JSONを膨張させない（token効率）。子プロセスと通信の失敗分類を握りつぶさない"],
  },
];

export function invariantsForPath(path: string, patchText: string): string[] {
  const lines: string[] = [];
  for (const rule of INVARIANT_RULES) {
    if (rule.match(path, patchText)) lines.push(...rule.lines);
  }
  return [...new Set(lines)];
}

export interface ChunkInputFile {
  path: string;
  mode: ChunkMode;
  perspectives: ReviewPerspective[];
  invariants: string[];
  priorFindings?: PriorFinding[];
  material: string;
}

/**
 * Packs files into chunks without ever losing one: every input file lands in
 * exactly one chunk or in `uncovered`. Full-review files pack before
 * verify-only files, and the two modes never share a chunk.
 */
export function buildChunks(
  files: readonly ChunkInputFile[],
  options: { charLimit?: number; maxChunks?: number } = {},
): { chunks: ReviewChunk[]; uncovered: string[] } {
  const charLimit = options.charLimit ?? CHUNK_CHAR_LIMIT;
  const maxChunks = options.maxChunks ?? MAX_CHUNKS;
  const ordered = [...files].sort((a, b) => {
    const rank = (f: ChunkInputFile) => (f.mode === "full" ? 0 : 1);
    return rank(a) - rank(b) || a.path.localeCompare(b.path);
  });

  const chunks: ReviewChunk[] = [];
  const uncovered: string[] = [];
  let current: ChunkInputFile[] = [];
  let currentChars = 0;

  const flush = () => {
    if (current.length === 0) return;
    if (chunks.length >= maxChunks) {
      uncovered.push(...current.map((f) => f.path));
    } else {
      const perspectives = [...new Set(current.flatMap((f) => f.perspectives))];
      chunks.push({
        id: `c${chunks.length + 1}`,
        mode: current[0]?.mode ?? "full",
        files: current.map((f) => f.path),
        perspectives,
        invariants: [...new Set(current.flatMap((f) => f.invariants))],
        priorFindings: current.flatMap((f) => f.priorFindings ?? []),
        material: current.map((f) => f.material).join("\n\n"),
      });
    }
    current = [];
    currentChars = 0;
  };

  for (const file of ordered) {
    const size = file.material.length;
    const modeChange = current.length > 0 && (current[0]?.mode ?? "full") !== file.mode;
    if (modeChange || (current.length > 0 && currentChars + size > charLimit)) flush();
    if (chunks.length >= maxChunks && current.length === 0) {
      uncovered.push(file.path);
      continue;
    }
    current.push(file);
    currentChars += size;
  }
  flush();
  return { chunks, uncovered };
}

interface GhPullFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
  previous_filename?: string;
}

function isGeneratedPath(path: string): boolean {
  return GENERATED_EXACT.has(path) || path.endsWith(".lock.yml");
}

function addedLinesOf(patch: string | undefined): string[] {
  if (!patch) return [];
  return patch
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .map((line) => line.slice(1));
}

let checkoutFilesCache: string[] | undefined;

/** TypeScript files in the default-branch checkout (for reference lookups). */
function checkoutTsFiles(): string[] {
  if (checkoutFilesCache) return checkoutFilesCache;
  const found: string[] = [];
  const walk = (dir: string) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= 2000) return;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "dist") walk(path);
      } else if (entry.name.endsWith(".ts")) {
        found.push(path);
      }
    }
  };
  for (const root of ["src", "scripts", "tests"]) walk(root);
  checkoutFilesCache = found;
  return found;
}

/** Declared symbols in added lines, looked up in the default-branch checkout (bounded, best-effort). */
function collectReferences(patch: string | undefined): string {
  const names = new Set<string>();
  for (const line of addedLinesOf(patch)) {
    const match = line.match(
      /^\s*(?:export\s+)?(?:async\s+)?(?:function|const|let|class|interface|type)\s+([A-Za-z_$][\w$]*)/,
    );
    if (match?.[1]) names.add(match[1]);
    if (names.size >= 4) break;
  }
  if (names.size === 0) return "";
  const patterns = [...names].map((name) => new RegExp(`\\b${name}\\b`));
  const lines: string[] = [];
  for (const path of checkoutTsFiles()) {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    const fileLines = text.split("\n");
    for (let i = 0; i < fileLines.length; i++) {
      const line = fileLines[i] ?? "";
      if (patterns.some((p) => p.test(line))) {
        lines.push(`${path}:${i + 1}: ${line.trim().slice(0, 160)}`);
        if (lines.length >= 12) return lines.join("\n");
      }
    }
  }
  return lines.join("\n");
}

function buildFileMaterial(file: GhPullFile): { material: string; truncated: boolean } {
  const from = file.previous_filename ? ` from ${file.previous_filename}` : "";
  const header = `### ${file.filename} (${file.status}${from} +${file.additions}/-${file.deletions})`;
  const body = file.patch ?? "(patch unavailable: binary file or too large)";
  const truncated = body.length > PER_FILE_MATERIAL_LIMIT;
  const slice = truncated ? body.slice(0, PER_FILE_MATERIAL_LIMIT) : body;
  const refs = file.filename.endsWith(".ts") ? collectReferences(file.patch) : "";
  const parts = [header, slice];
  if (truncated) parts.push(`…(truncated: ${body.length} chars total)`);
  if (refs) parts.push(`#### 参照箇所（既定ブランチ）\n${refs}`);
  return { material: parts.join("\n"), truncated };
}

function fetchTextAtRef(repo: string, path: string, ref: string): string | undefined {
  try {
    const encoded = gh(["api", `repos/${repo}/contents/${path}?ref=${ref}`, "--jq", ".content"]);
    return Buffer.from(encoded.replace(/\n/g, ""), "base64").toString("utf8");
  } catch {
    return undefined;
  }
}

function emptyPacket(partial: Partial<PreparePacket>, error: string): PreparePacket {
  return {
    prNumber: partial.prNumber ?? 0,
    repo: partial.repo ?? "sakamoto66/wiz-browser",
    headSha: partial.headSha ?? "",
    baseSha: partial.baseSha ?? "",
    baseRefName: partial.baseRefName ?? "",
    baseIsDefaultBranch: partial.baseIsDefaultBranch ?? false,
    author: partial.author ?? "",
    isFork: partial.isFork ?? false,
    isDependabot: partial.isDependabot ?? false,
    aiEnabled: partial.aiEnabled ?? false,
    mode: partial.mode ?? "full",
    deterministicRisk: partial.deterministicRisk ?? "high",
    deterministicReasons: partial.deterministicReasons ?? [error],
    packageJsonInspected: partial.packageJsonInspected ?? false,
    lockfileChanged: partial.lockfileChanged ?? false,
    perspectives: partial.perspectives ?? [],
    diffChars: partial.diffChars ?? Number.MAX_SAFE_INTEGER,
    files: partial.files ?? [],
    chunks: [],
    uncovered: partial.uncovered ?? [],
    reviewRound: partial.reviewRound ?? 0,
    previousCoverage: partial.previousCoverage ?? {},
    previousBlockerFiles: partial.previousBlockerFiles ?? [],
    error,
  };
}

export function buildPacket(): PreparePacket {
  const prNumber = Number(process.env.PR_NUMBER ?? "");
  const headSha = process.env.HEAD_SHA ?? "";
  const repo = process.env.GITHUB_REPOSITORY ?? "sakamoto66/wiz-browser";
  const defaultBranch = process.env.DEFAULT_BRANCH ?? "main";
  const isFork = process.env.IS_FORK === "true";
  if (!Number.isInteger(prNumber) || prNumber <= 0 || !headSha) {
    return emptyPacket({}, "PR_NUMBER and HEAD_SHA are required.");
  }

  const pr = viewPr(prNumber);
  const author = pr.author.login;
  const isDependabot = author === "dependabot[bot]" || author === "app/dependabot";
  // Read live: a re-run or a queued job carries the labels of its original event.
  if (pr.labels.some((l) => l.name === LABEL_PAUSED)) {
    return {
      ...emptyPacket({ prNumber, repo, headSha, author, isFork, isDependabot }, ""),
      paused: true,
      error: undefined,
    };
  }
  if (pr.headRefOid !== headSha) {
    return emptyPacket(
      { prNumber, repo, headSha, author, isFork, isDependabot, baseRefName: pr.baseRefName },
      "head moved before prepare; the newer run reviews it.",
    );
  }

  const ghFiles = ghJson<GhPullFile[]>(["api", `repos/${repo}/pulls/${prNumber}/files`, "--paginate"]);
  const allFiles: FileDiff[] = ghFiles.map((f) => ({
    path: f.filename,
    status: (f.status === "added" || f.status === "removed" || f.status === "renamed"
      ? f.status
      : "modified") as FileDiff["status"],
    additions: f.additions,
    deletions: f.deletions,
    patch: f.patch,
    previousPath: f.previous_filename,
  }));
  const touchesPackageJson = ghFiles.some(
    (f) => f.filename === "package.json" || f.previous_filename === "package.json",
  );
  const risk = classifyPrRisk({
    author,
    files: allFiles,
    packageJsonBefore: touchesPackageJson ? fetchTextAtRef(repo, "package.json", pr.baseRefOid ?? "") : undefined,
    packageJsonAfter: touchesPackageJson ? fetchTextAtRef(repo, "package.json", headSha) : undefined,
  });

  const comments = fetchComments(repo, prNumber);
  const botComment = findBotStateComment(comments);
  const prevState: ReviewState =
    (botComment && parseStateFromComment(botComment.body)) || createInitialState(risk.risk);
  const previousCoverage = prevState.coverage;
  const dismissed = new Set([...prevState.dismissedFingerprints, ...collectDismissedFingerprints(comments)]);
  const previousBlockers = prevState.findings.filter(
    (f) => (f.severity === "P0" || f.severity === "P1") && !dismissed.has(f.fingerprint),
  );
  const previousBlockerFiles = [...new Set(previousBlockers.map((f) => f.file))];

  const reviewable = ghFiles.filter((f) => !isGeneratedPath(f.filename));
  const files: ChangedFileMaterial[] = reviewable.map((f) => {
    const patchHash = patchHashOf(f.patch, f.status, f.filename);
    return {
      path: f.filename,
      status: (f.status === "added" || f.status === "removed" || f.status === "renamed"
        ? f.status
        : "modified") as FileDiff["status"],
      additions: f.additions,
      deletions: f.deletions,
      patchHash,
      truncated: (f.patch?.length ?? 0) > PER_FILE_MATERIAL_LIMIT || f.patch === undefined,
      coveredBefore: previousCoverage[f.filename] === patchHash,
    };
  });

  // A patch the API did not return means we cannot know what was read: push the diff over the auto-merge ceiling.
  const diffChars =
    reviewable.reduce((sum, f) => sum + (f.patch?.length ?? 0), 0) +
    (reviewable.some((f) => f.patch === undefined) ? 100_000 : 0);

  const base = {
    prNumber,
    repo,
    headSha,
    baseSha: pr.baseRefOid ?? "",
    baseRefName: pr.baseRefName,
    baseIsDefaultBranch: pr.baseRefName === defaultBranch,
    author,
    isFork,
    isDependabot,
    deterministicRisk: risk.risk,
    deterministicReasons: risk.reasons,
    packageJsonInspected: touchesPackageJson,
    lockfileChanged: ghFiles.some((f) => f.filename === "package-lock.json"),
    perspectives: risk.perspectives,
    diffChars,
    files,
    reviewRound: prevState.reviewRound,
    previousCoverage,
    previousBlockerFiles,
  };

  if (isFork || isDependabot) {
    return {
      ...emptyPacket(base, ""),
      aiEnabled: false,
      mode: "deterministic_only",
      uncovered: files.map((f) => f.path),
      error: undefined,
    };
  }

  const allCoveredBefore = files.every((f) => f.coveredBefore);
  const capReached =
    prevState.reviewRound >= MAX_REVIEW_ROUNDS && (!allCoveredBefore || previousBlockerFiles.length > 0);
  if (capReached) {
    return {
      ...emptyPacket(base, ""),
      aiEnabled: true,
      mode: "cap_reached",
      uncovered: files.filter((f) => !f.coveredBefore).map((f) => f.path),
      error: undefined,
    };
  }

  const pending = files.filter((f) => !f.coveredBefore || previousBlockerFiles.includes(f.path));
  const byPath = new Map(reviewable.map((f) => [f.filename, f]));
  const inputs: ChunkInputFile[] = pending.map((f) => {
    const ghFile = byPath.get(f.path);
    const { material } = buildFileMaterial(
      ghFile ?? { filename: f.path, status: f.status, additions: f.additions, deletions: f.deletions },
    );
    const wasReadBefore = previousCoverage[f.path] !== undefined;
    const mode: ChunkMode = wasReadBefore && previousBlockerFiles.includes(f.path) ? "verify_only" : "full";
    // Also in full mode (coverage lost or never gained): the model must answer for every prior blocker it re-reads.
    const priorFindings: PriorFinding[] = previousBlockers
      .filter((finding) => finding.file === f.path)
      .map((finding) => ({
        fingerprint: finding.fingerprint,
        file: finding.file,
        line: finding.line,
        severity: finding.severity,
        summary: finding.summary,
        failureScenario: finding.failureScenario,
      }));
    return {
      path: f.path,
      mode,
      priorFindings,
      perspectives: selectPerspectivesForFiles([
        { path: f.path, status: f.status, additions: f.additions, deletions: f.deletions, patch: ghFile?.patch },
      ]),
      invariants: [
        ...new Set(
          [f.path, ghFile?.previous_filename ?? f.path].flatMap((p) => invariantsForPath(p, ghFile?.patch ?? "")),
        ),
      ],
      material,
    };
  });
  const { chunks, uncovered } = buildChunks(inputs);
  const pendingPaths = new Set(pending.map((f) => f.path));

  return {
    ...emptyPacket(base, ""),
    aiEnabled: true,
    mode: inputs.length > 0 && inputs.every((i) => i.mode === "verify_only") ? "verify_only" : "full",
    chunks,
    // Files in no chunk (over the chunk cap) stay uncovered; covered-before files are not.
    uncovered: [...uncovered, ...files.filter((f) => !f.coveredBefore && !pendingPaths.has(f.path)).map((f) => f.path)],
    error: undefined,
  };
}

function main(): void {
  let packet: PreparePacket;
  try {
    packet = buildPacket();
  } catch (error) {
    // Preserve PR number / head SHA from the environment so publish can still
    // post the "review incomplete" comment instead of vanishing.
    const prNumber = Number(process.env.PR_NUMBER ?? "");
    packet = emptyPacket(
      {
        prNumber: Number.isInteger(prNumber) && prNumber > 0 ? prNumber : 0,
        repo: process.env.GITHUB_REPOSITORY ?? "sakamoto66/wiz-browser",
        headSha: process.env.HEAD_SHA ?? "",
        baseRefName: "",
        isFork: process.env.IS_FORK === "true",
      },
      error instanceof Error ? error.message : String(error),
    );
  }
  mkdirSync(reviewWorkdir(), { recursive: true });
  writeFileSync(workFile("prepare.json"), JSON.stringify(packet, null, 2));
  process.stdout.write(
    `prepare: mode=${packet.mode} ai=${packet.aiEnabled} chunks=${packet.chunks.length} uncovered=${packet.uncovered.length} risk=${packet.deterministicRisk}${packet.error ? ` error=${packet.error}` : ""}\n`,
  );
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main();
