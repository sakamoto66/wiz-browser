/**
 * Deterministic PR risk classifier for wiz-browser.
 * Evaluates changed paths, diff size, author trust, dependency semver jumps, and guard weakenings without AI.
 */

export type RiskLevel = "low" | "medium" | "high";
export type ReviewPerspective = "correctness" | "security" | "architecture" | "performance" | "docs";

export interface FileDiff {
  path: string;
  status: "added" | "modified" | "removed" | "renamed";
  additions: number;
  deletions: number;
  /** Unified diff patch text when available (used for guard-weakening and package.json semver checks). */
  patch?: string;
  /** Old path of a rename: moving a sensitive file or a test away counts like touching it. */
  previousPath?: string;
}

export interface PrDiffSummary {
  author: string;
  ownerLogin?: string;
  files: FileDiff[];
  /** Optional raw before/after package.json contents for accurate dependency semver classification. */
  packageJsonBefore?: string;
  packageJsonAfter?: string;
}

export interface RiskResult {
  risk: RiskLevel;
  reasons: string[];
  perspectives: ReviewPerspective[];
  stats: {
    totalFiles: number;
    codeFiles: number;
    codeLines: number;
  };
}

const RISK_RANK: Readonly<Record<RiskLevel, number>> = {
  low: 0,
  medium: 1,
  high: 2,
};

export function compareRisk(a: RiskLevel, b: RiskLevel): number {
  return RISK_RANK[a] - RISK_RANK[b];
}

export function maxRisk(...levels: (RiskLevel | undefined | null)[]): RiskLevel {
  let result: RiskLevel = "low";
  for (const level of levels) {
    if (level && RISK_RANK[level] > RISK_RANK[result]) result = level;
  }
  return result;
}

const HIGH_RISK_EXACT_PATHS = new Set([
  "src/storage/auth.ts",
  "src/browser/request-guard.ts",
  "src/engines/config.ts",
  "src/policies/jev-client.ts",
  "src/mcp/schemas.ts",
  "src/commands/context.ts",
  "scripts/release.ts",
  "vitest.config.ts",
  "tests/setup.ts",
  "AGENTS.md",
]);

const HIGH_RISK_PREFIXES = [
  ".github/workflows/",
  // The review rules and the reviewer itself: a change here must not approve itself.
  ".github/review/",
  "scripts/review/",
  ".githooks/",
  "tests/golden/",
];

const CORE_RUNTIME_PREFIXES = [
  "src/agent/",
  "src/browser/",
  "src/service/",
  "src/policies/",
  "src/ipc/",
  "src/mcp/",
  "src/storage/",
  "src/engines/",
  "src/scans/",
];

const SECURITY_PREFIXES = [
  "src/browser/",
  "src/storage/",
  "src/engines/",
  "src/mcp/",
  "src/policies/",
  // Layers that talk to the network, spawn processes, or hold session state must
  // be security-reviewed even when a path rule would miss them.
  "src/agent/",
  "src/service/",
  "src/commands/",
  ".github/",
  "scripts/",
  ".wiz-browser/playbooks/",
  "examples/playbooks/",
];

const PERFORMANCE_PREFIXES = ["src/agent/", "src/browser/", "src/scans/", "src/policies/", "assets/"];

const PERFORMANCE_EXACT = new Set(["src/output.ts", "src/mcp/format.ts"]);

function isDocPath(path: string): boolean {
  return path.startsWith("docs/") || /^[^/]+\.md$/.test(path);
}

function isLockfilePath(path: string): boolean {
  return path === "package-lock.json" || path === "pnpm-lock.yaml" || path === "yarn.lock";
}

function isTestPath(path: string): boolean {
  return path.startsWith("tests/") && path.endsWith(".test.ts");
}

function isSkillPath(path: string): boolean {
  return path.startsWith("skills/") || path.startsWith(".agents/skills/") || path.startsWith(".claude/skills/");
}

function isTrustedAuthor(author: string, ownerLogin: string): boolean {
  const normalized = author.toLowerCase();
  return normalized === ownerLogin.toLowerCase() || normalized === "dependabot[bot]" || normalized === "app/dependabot";
}

type SemverChange = "major" | "minor" | "patch" | "unknown";

function parseSemverTuple(raw: string): [number, number, number] | null {
  const match = raw.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function classifySemverDiff(before: string | undefined, after: string | undefined): SemverChange {
  if (!before || !after) return "unknown";
  const a = parseSemverTuple(before);
  const b = parseSemverTuple(after);
  if (!a || !b) return "unknown";
  if (a[0] !== b[0]) return "major";
  if (a[1] !== b[1]) return "minor";
  if (a[2] !== b[2]) return "patch";
  return "patch";
}

function inspectPackageJsonRisk(
  beforeRaw: string | undefined,
  afterRaw: string | undefined,
): { level: RiskLevel; reasons: string[] } {
  if (!beforeRaw || !afterRaw) {
    return { level: "high", reasons: ["package.json modified (unable to compare semver diff cleanly)"] };
  }
  let before: Record<string, unknown>;
  let after: Record<string, unknown>;
  try {
    before = JSON.parse(beforeRaw) as Record<string, unknown>;
    after = JSON.parse(afterRaw) as Record<string, unknown>;
  } catch {
    return { level: "high", reasons: ["package.json JSON parse failed"] };
  }

  let level: RiskLevel = "low";
  const reasons: string[] = [];

  // The version: scripts/release.ts asks a person before it merges a release, so auto-merge must not do it first.
  const fields = ["version", "files", "bin", "exports", "scripts", "engines", "main", "type"];
  for (const field of [...fields, "peerDependencies", "overrides"]) {
    if (JSON.stringify(before[field]) !== JSON.stringify(after[field])) {
      level = maxRisk(level, "high");
      reasons.push(`package.json field "${field}" changed`);
    }
  }

  const runtime = (pkg: Record<string, unknown>) =>
    ({ ...(pkg.dependencies as object), ...(pkg.optionalDependencies as object) }) as Record<string, string>;
  const beforeDeps = runtime(before);
  const afterDeps = runtime(after);
  const runtimeKeys = new Set([...Object.keys(beforeDeps), ...Object.keys(afterDeps)]);
  for (const dep of runtimeKeys) {
    if (beforeDeps[dep] === afterDeps[dep]) continue;
    const change = classifySemverDiff(beforeDeps[dep], afterDeps[dep]);
    if (change === "patch") {
      reasons.push(`runtime dependency "${dep}" patch update (${beforeDeps[dep]} -> ${afterDeps[dep]})`);
    } else {
      level = maxRisk(level, "high");
      reasons.push(
        `runtime dependency "${dep}" ${change} change (${beforeDeps[dep] ?? "added"} -> ${afterDeps[dep] ?? "removed"})`,
      );
    }
  }

  const beforeDev = (before.devDependencies ?? {}) as Record<string, string>;
  const afterDev = (after.devDependencies ?? {}) as Record<string, string>;
  const devKeys = new Set([...Object.keys(beforeDev), ...Object.keys(afterDev)]);
  for (const dep of devKeys) {
    if (beforeDev[dep] === afterDev[dep]) continue;
    const change = classifySemverDiff(beforeDev[dep], afterDev[dep]);
    if (change === "major" || change === "unknown") {
      level = maxRisk(level, "medium");
      reasons.push(
        `devDependency "${dep}" ${change} change (${beforeDev[dep] ?? "added"} -> ${afterDev[dep] ?? "removed"})`,
      );
    }
  }

  return { level, reasons };
}

function addedLines(patch: string | undefined): string[] {
  if (!patch) return [];
  return patch
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .map((line) => line.slice(1));
}

function selectPerspectives(files: FileDiff[]): ReviewPerspective[] {
  const selected = new Set<ReviewPerspective>();
  let hasCode = false;
  let hasSrcOrTests = false;
  let hasSecurity = false;
  let hasPerf = false;
  let hasDocsOrSkills = false;

  for (const p of files.flatMap((f) => (f.previousPath ? [f.path, f.previousPath] : [f.path]))) {
    if (isDocPath(p) || isSkillPath(p) || p === "src/mcp/schemas.ts" || p === "package.json") {
      hasDocsOrSkills = true;
    }
    if (!isDocPath(p) && !isLockfilePath(p)) hasCode = true;
    if (p.startsWith("src/") || p.startsWith("tests/")) hasSrcOrTests = true;
    if (SECURITY_PREFIXES.some((prefix) => p.startsWith(prefix)) || p === "package.json") hasSecurity = true;
    if (PERFORMANCE_PREFIXES.some((prefix) => p.startsWith(prefix)) || PERFORMANCE_EXACT.has(p)) hasPerf = true;
  }

  if (hasCode) selected.add("correctness");
  if (hasSecurity) selected.add("security");
  if (hasSrcOrTests) selected.add("architecture");
  if (hasPerf) selected.add("performance");
  if (hasDocsOrSkills || selected.size === 0) selected.add("docs");

  const order: ReviewPerspective[] = ["correctness", "security", "architecture", "performance", "docs"];
  return order.filter((p) => selected.has(p));
}

// Side-effecting behaviour in added lines pulls in security/performance review
// regardless of path: a pure path rule misses e.g. network calls added under
// src/agent/.
const SECURITY_SIGNAL =
  /\b(fetch\s*\(|WebSocket|node:https?|undici|axios)\b|\b(execFile|execFileSync|spawn|spawnSync|execSync)\s*\(|\bchild_process\b|\b(writeFile|writeFileSync|createWriteStream|rm\s*\(|unlink|rename\s*\()\b|\bprocess\.env\b|\b(api[_-]?key|secret|password|passwd|access[_-]?token|auth[_-]?token)\b/i;
const PERFORMANCE_SIGNAL = /\b(screenshot|domSnapshot|observeDom|snapshotDom|settle\s*\()\b/;

/** Path rules plus signals from the added lines themselves (see ai-review.md, レビュー観点の深掘り). */
export function selectPerspectivesForFiles(files: FileDiff[]): ReviewPerspective[] {
  const selected = new Set<ReviewPerspective>(selectPerspectives(files));
  let addedText = "";
  for (const file of files) {
    addedText += addedLines(file.patch).join("\n");
    if (addedText.length > 200_000) break;
  }
  if (addedText) {
    if (SECURITY_SIGNAL.test(addedText)) selected.add("security");
    if (PERFORMANCE_SIGNAL.test(addedText)) selected.add("performance");
  }
  const order: ReviewPerspective[] = ["correctness", "security", "architecture", "performance", "docs"];
  return order.filter((p) => selected.has(p));
}

export function classifyPrRisk(input: PrDiffSummary): RiskResult {
  const ownerLogin = input.ownerLogin ?? "sakamoto66";
  let risk: RiskLevel = "low";
  const reasons: string[] = [];

  if (!isTrustedAuthor(input.author, ownerLogin)) {
    risk = maxRisk(risk, "high");
    reasons.push(`external contributor (@${input.author}) requires human review`);
  }

  let codeFiles = 0;
  let codeLines = 0;
  let coreFiles = 0;
  let coreLines = 0;

  for (const file of input.files) {
    const p = file.path;
    const paths = file.previousPath ? [p, file.previousPath] : [p];
    const lines = file.additions + file.deletions;

    for (const path of paths) {
      if (HIGH_RISK_EXACT_PATHS.has(path) || HIGH_RISK_PREFIXES.some((prefix) => path.startsWith(prefix))) {
        risk = maxRisk(risk, "high");
        reasons.push(`sensitive/contract path modified: ${path}`);
      }
    }
    if (file.previousPath && isTestPath(file.previousPath) && !isTestPath(p)) {
      risk = maxRisk(risk, "high");
      reasons.push(`test file moved away: ${file.previousPath}`);
    }

    if (p === "package.json") {
      const pkgRisk = inspectPackageJsonRisk(input.packageJsonBefore, input.packageJsonAfter);
      risk = maxRisk(risk, pkgRisk.level);
      reasons.push(...pkgRisk.reasons);
    }

    if (isTestPath(p) && file.status === "removed") {
      risk = maxRisk(risk, "high");
      reasons.push(`test file deleted: ${p}`);
    }

    if (file.patch) {
      for (const line of addedLines(file.patch)) {
        if (isTestPath(p) && /\b(test|it|describe)\.(skip|only)\s*\(/.test(line)) {
          risk = maxRisk(risk, "high");
          reasons.push(`test skipping/focusing added in ${p}`);
          break;
        }
        const ignoreMatch = line.match(/(?:\/\/|\/\*)\s*biome-ignore\s+([^\s:]+)(.*)$/);
        if (ignoreMatch) {
          const rest = ignoreMatch[2].trim();
          if (!rest.startsWith(":") || rest.slice(1).trim().length < 3) {
            risk = maxRisk(risk, "high");
            reasons.push(`unjustified biome-ignore added in ${p}`);
            break;
          }
        }
      }
    }

    if (paths.some(isSkillPath)) {
      risk = maxRisk(risk, "medium");
      reasons.push(`skill instructions modified: ${p}`);
    }

    if (paths.some((path) => CORE_RUNTIME_PREFIXES.some((prefix) => path.startsWith(prefix)))) {
      coreFiles += 1;
      coreLines += lines;
    }

    if (paths.some((path) => !isDocPath(path) && !isLockfilePath(path) && path !== "package.json")) {
      codeFiles += 1;
      codeLines += lines;
    }
  }

  if (codeLines > 400 || codeFiles > 15) {
    risk = maxRisk(risk, "high");
    reasons.push(`large code diff (${codeFiles} files, ${codeLines} lines)`);
  } else if (codeLines > 150) {
    risk = maxRisk(risk, "medium");
    reasons.push(`medium code diff (${codeFiles} files, ${codeLines} lines)`);
  }

  if (coreLines > 50 || coreFiles >= 4) {
    risk = maxRisk(risk, "medium");
    reasons.push(`core runtime change (${coreFiles} files, ${coreLines} lines)`);
  }

  const allTestsOnly = input.files.length > 0 && input.files.every((f) => isTestPath(f.path) || isDocPath(f.path));
  if (!allTestsOnly && (codeLines > 50 || codeFiles > 3)) {
    risk = maxRisk(risk, "medium");
    reasons.push(`non-trivial code change (${codeFiles} files, ${codeLines} lines)`);
  }

  if (reasons.length === 0) {
    reasons.push("low-risk scope (docs, tests, safe dependency patch/minor, or tiny internal change)");
  }

  return {
    risk,
    reasons: [...new Set(reasons)],
    perspectives: selectPerspectivesForFiles(input.files),
    stats: {
      totalFiles: input.files.length,
      codeFiles,
      codeLines,
    },
  };
}
