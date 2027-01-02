/**
 * Deterministic architecture, boundary, and AGENTS.md invariant checks.
 * Runs in unit tests and pre-commit without any browser or external API calls.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { describe, expect, test } from "vitest";

const DEFAULT_MAX_LINES = 350;

/**
 * Ratchet caps for existing src/ files that exceed DEFAULT_MAX_LINES.
 * Existing large files may shrink (and should have their cap lowered), but must not silently bloat further.
 */
const LEGACY_LINE_CAPS: Readonly<Record<string, number>> = {
  "src/browser/index.ts": 492,
  "src/engines/local.ts": 380,
  "src/service/playbook.ts": 365,
  "src/storage/playbook/format.ts": 400,
};

/** Ratchet caps for existing research/ files that exceed DEFAULT_MAX_LINES, under the same rule as LEGACY_LINE_CAPS. */
const RESEARCH_LEGACY_LINE_CAPS: Readonly<Record<string, number>> = {
  "research/batch/registry.ts": 404,
  "research/drilldown-probe.ts": 377,
  "research/progress/records.ts": 368,
  "research/web.ts": 394,
  "research/webarena/html.ts": 417,
};

function walkTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name).replaceAll("\\", "/");
    if (entry.isDirectory()) results.push(...walkTsFiles(full));
    else if (full.endsWith(".ts")) results.push(full);
  }
  return results.sort();
}

function relativeImports(filePath: string): string[] {
  const source = readFileSync(filePath, "utf8");
  const imports: string[] = [];
  for (const match of source.matchAll(/(?:from|import)\s+["'](\.[^"']+)["']/g)) {
    const resolved = normalize(join(dirname(filePath), match[1])).replaceAll("\\", "/");
    imports.push(resolved);
  }
  return imports;
}

function topLayer(filePath: string): string {
  const parts = filePath.split("/");
  return parts[0] === "src" && parts.length > 2 ? parts[1] : "(root)";
}

/** Files over their cap: the legacy cap when the file has one, else DEFAULT_MAX_LINES. */
function lineCapViolations(files: string[], legacyCaps: Readonly<Record<string, number>>): string[] {
  const violations: string[] = [];
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split("\n").length;
    const cap = legacyCaps[file] ?? DEFAULT_MAX_LINES;
    if (lines > cap) {
      violations.push(`${file}: ${lines} lines exceeds cap ${cap} (split module instead of growing)`);
    }
  }
  return violations;
}

describe("architecture and AGENTS.md invariants", () => {
  const srcFiles = walkTsFiles("src");
  const researchFiles = walkTsFiles("research");

  test("src/ has zero circular imports", () => {
    const adj = new Map<string, string[]>();
    for (const file of srcFiles) {
      adj.set(
        file,
        relativeImports(file).filter((target) => existsSync(target)),
      );
    }
    const visited = new Set<string>();
    const onStack = new Set<string>();
    const cycles: string[] = [];

    function dfs(node: string, trail: string[]): void {
      visited.add(node);
      onStack.add(node);
      for (const next of adj.get(node) ?? []) {
        if (!visited.has(next)) {
          dfs(next, [...trail, next]);
        } else if (onStack.has(next)) {
          cycles.push([...trail.slice(trail.indexOf(next)), next].join(" -> "));
        }
      }
      onStack.delete(node);
    }

    for (const file of srcFiles) {
      if (!visited.has(file)) dfs(file, [file]);
    }
    expect(cycles).toEqual([]);
  });

  test("module layer boundaries are respected", () => {
    const violations: string[] = [];
    for (const file of srcFiles) {
      const layer = topLayer(file);
      const source = readFileSync(file, "utf8");
      for (const target of relativeImports(file)) {
        if (target.startsWith("research/") || target.startsWith("tasks/")) {
          violations.push(`${file} must not import research/tasks (${target})`);
        }
        if ((layer === "core" || layer === "ipc") && target.startsWith("src/")) {
          const targetLayer = topLayer(target);
          if (targetLayer !== layer) {
            violations.push(`${file} (${layer}) must not depend on ${targetLayer} (${target})`);
          }
        }
      }
      if (file === "src/mcp/server.ts") {
        if (/from\s+["']playwright-core["']/.test(source)) {
          violations.push("src/mcp/server.ts must not import playwright-core directly (keep browser in worker.ts)");
        }
        for (const target of relativeImports(file)) {
          if (target.startsWith("src/browser/")) {
            violations.push(`src/mcp/server.ts must not import browser layer directly (${target})`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test("src/ never invokes provider AI SDKs, host agent CLIs, or .env loaders", () => {
    const forbiddenPatterns: { label: string; pattern: RegExp }[] = [
      { label: "AI provider SDK import", pattern: /from\s+["'](@anthropic-ai\/sdk|openai|@google\/genai)["']/ },
      { label: "direct host agent CLI invocation", pattern: /\b(claude\s+-p|codex\s+exec|agy\s+-p|acpx)\b/ },
      { label: "dotenv loader", pattern: /from\s+["']dotenv["']|dotenv\/config/ },
    ];
    const violations: string[] = [];
    for (const file of srcFiles) {
      const source = readFileSync(file, "utf8");
      for (const { label, pattern } of forbiddenPatterns) {
        if (pattern.test(source)) violations.push(`${file}: forbidden ${label}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test("every biome-ignore comment includes a justification reason", () => {
    const files = [...srcFiles, ...walkTsFiles("scripts")];
    const violations: string[] = [];
    for (const file of files) {
      const lines = readFileSync(file, "utf8").split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const match = line.match(/(?:\/\/|\/\*)\s*biome-ignore\s+([^\s:]+)(.*)$/);
        if (!match) continue;
        const rest = match[2].trim();
        if (!rest.startsWith(":") || rest.slice(1).trim().length < 3) {
          violations.push(`${file}:${i + 1}: biome-ignore must include ": <reason>"`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test("starter playbooks in examples/playbooks/ remain draft and free of secrets", () => {
    const tracked = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" })
      .split("\0")
      .filter((p) => Boolean(p) && existsSync(p));
    const examplePlaybooks = tracked.filter((p) => p.startsWith("examples/playbooks/") && p.endsWith(".toml"));
    expect(examplePlaybooks.length).toBeGreaterThan(0);

    const statusViolations: string[] = [];
    for (const file of examplePlaybooks) {
      const content = readFileSync(file, "utf8");
      const status = content.match(/^status\s*=\s*"([^"]+)"/m)?.[1];
      if (status !== "draft") statusViolations.push(`${file}: expected status="draft", got ${status ?? "none"}`);
    }
    expect(statusViolations).toEqual([]);

    const secretPatterns: { name: string; pattern: RegExp }[] = [
      {
        name: "OpenAI / OpenRouter / Anthropic key",
        pattern: /\b(sk-or-v1-[a-zA-Z0-9]{20,}|sk-ant-[a-zA-Z0-9_-]{20,}|sk-proj-[a-zA-Z0-9_-]{20,})\b/,
      },
      { name: "GitHub PAT", pattern: /\b(ghp_[a-zA-Z0-9]{30,}|github_pat_[a-zA-Z0-9_]{30,})\b/ },
      { name: "AWS access key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
      { name: "Private key block", pattern: /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
    ];
    const scanTargets = tracked.filter(
      (p) =>
        (p.startsWith("src/") ||
          p.startsWith("scripts/") ||
          p.startsWith(".github/") ||
          p.endsWith(".toml") ||
          p.endsWith(".md")) &&
        p !== "tests/architecture.test.ts",
    );
    const secretHits: string[] = [];
    for (const file of scanTargets) {
      const content = readFileSync(file, "utf8");
      for (const { name, pattern } of secretPatterns) {
        if (pattern.test(content)) secretHits.push(`${file}: matched ${name}`);
      }
    }
    expect(secretHits).toEqual([]);
  });

  test("only completion.ts creates GOAL_REPORTED results", () => {
    const violations: string[] = [];
    for (const file of walkTsFiles("src/agent")) {
      if (file === "src/agent/completion.ts" || file === "src/agent/outcomes.ts" || file === "src/agent/index.ts") {
        continue;
      }
      const source = readFileSync(file, "utf8");
      if (/finish\(\s*GOAL_REPORTED/.test(source)) {
        violations.push(`${file} creates a GOAL_REPORTED result outside completion.ts`);
      }
      if (/finalizeDone\s*\(/.test(source)) {
        violations.push(`${file} still calls finalizeDone`);
      }
    }
    expect(violations).toEqual([]);
  });

  test("src/ file lengths obey the size ratchet", () => {
    expect(lineCapViolations(srcFiles, LEGACY_LINE_CAPS)).toEqual([]);
  });

  test("research/ file lengths obey the size ratchet", () => {
    expect(lineCapViolations(researchFiles, RESEARCH_LEGACY_LINE_CAPS)).toEqual([]);
  });
});
