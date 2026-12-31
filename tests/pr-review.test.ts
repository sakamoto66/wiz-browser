/**
 * Offline unit tests for deterministic PR risk classification, the review
 * state machine, chunking, finding sanitisation and the auto-merge decision.
 * fetch is stubbed; no real API is ever called.
 */

import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { analyzePacket, type ChunkResult } from "../scripts/review/analyze.ts";
import { sanitizeFindings } from "../scripts/review/findings.ts";
import { gh } from "../scripts/review/gh.ts";
import { autoMergeStillEligible, decideReviewOutcome, MAX_AUTO_MERGE_DIFF_CHARS } from "../scripts/review/outcome.ts";
import { buildChunks, type PreparePacket } from "../scripts/review/prepare.ts";
import { buildChunkPrompt } from "../scripts/review/prompts.ts";
import { carriedOverState, evaluateReview, newlyCoveredPaths } from "../scripts/review/publish.ts";
import { classifyPrRisk, maxRisk, selectPerspectivesForFiles } from "../scripts/review/risk.ts";
import {
  createInitialState,
  deduplicateFindings,
  findBotStateComment,
  LABEL_PAUSED,
  MAX_REVIEW_ROUNDS,
  parseStateFromComment,
  REVIEW_COMMENT_MARKER,
  type ReviewFinding,
  type ReviewState,
  renderReviewComment,
  serializeStateMarker,
} from "../scripts/review/state.ts";

describe("deterministic PR risk classifier", () => {
  test("docs-only PR by owner is low risk", () => {
    const res = classifyPrRisk({
      author: "sakamoto66",
      files: [
        { path: "docs/reference/tools.md", status: "modified", additions: 12, deletions: 4 },
        { path: "docs/reference/tools.ja.md", status: "modified", additions: 14, deletions: 4 },
      ],
    });
    expect(res.risk).toBe("low");
    expect(res.perspectives).toEqual(["docs"]);
  });

  test("Dependabot runtime patch update and devDependency minor update are low risk", () => {
    const before = JSON.stringify({
      dependencies: { "playwright-core": "~1.66.0" },
      devDependencies: { knip: "^6.44.1" },
    });
    const after = JSON.stringify({
      dependencies: { "playwright-core": "~1.66.1" },
      devDependencies: { knip: "^6.57.0" },
    });
    const res = classifyPrRisk({
      author: "dependabot[bot]",
      files: [
        { path: "package.json", status: "modified", additions: 2, deletions: 2 },
        { path: "package-lock.json", status: "modified", additions: 40, deletions: 40 },
      ],
      packageJsonBefore: before,
      packageJsonAfter: after,
    });
    expect(res.risk).toBe("low");
  });

  test("runtime dependency minor bump or sensitive path escalates to high risk", () => {
    const depBump = classifyPrRisk({
      author: "dependabot[bot]",
      files: [{ path: "package.json", status: "modified", additions: 1, deletions: 1 }],
      packageJsonBefore: JSON.stringify({ dependencies: { undici: "^8.12.3" } }),
      packageJsonAfter: JSON.stringify({ dependencies: { undici: "^8.13.0" } }),
    });
    expect(depBump.risk).toBe("high");

    const schemaEdit = classifyPrRisk({
      author: "sakamoto66",
      files: [{ path: "src/mcp/schemas.ts", status: "modified", additions: 5, deletions: 2 }],
    });
    expect(schemaEdit.risk).toBe("high");
    expect(schemaEdit.perspectives).toContain("security");
    expect(schemaEdit.perspectives).toContain("docs");

    const goldenEdit = classifyPrRisk({
      author: "sakamoto66",
      files: [{ path: "tests/golden/cases.json", status: "modified", additions: 2, deletions: 2 }],
    });
    expect(goldenEdit.risk).toBe("high");
  });

  test("test weakening (.skip / deleted test) or external contributor escalates to high risk", () => {
    const skipped = classifyPrRisk({
      author: "sakamoto66",
      files: [
        {
          path: "tests/check.test.ts",
          status: "modified",
          additions: 1,
          deletions: 1,
          patch: "+test.skip('broken test', () => {});",
        },
      ],
    });
    expect(skipped.risk).toBe("high");

    const external = classifyPrRisk({
      author: "random-contributor",
      files: [{ path: "README.md", status: "modified", additions: 1, deletions: 1 }],
    });
    expect(external.risk).toBe("high");
  });

  test("core runtime medium diff or skill edits are medium risk", () => {
    const coreEdit = classifyPrRisk({
      author: "sakamoto66",
      files: [{ path: "src/browser/settle.ts", status: "modified", additions: 60, deletions: 10 }],
    });
    expect(coreEdit.risk).toBe("medium");
    expect(coreEdit.perspectives).toEqual(["correctness", "security", "architecture", "performance"]);

    const skillEdit = classifyPrRisk({
      author: "sakamoto66",
      files: [{ path: "skills/wiz-browser-site/SKILL.md", status: "modified", additions: 8, deletions: 2 }],
    });
    expect(skillEdit.risk).toBe("medium");
  });

  test("changes to the review rules or the reviewer are high risk", () => {
    for (const path of ["AGENTS.md", ".github/review/charter.md", "scripts/review/state.ts"]) {
      const result = classifyPrRisk({
        author: "sakamoto66",
        files: [{ path, status: "modified", additions: 1, deletions: 0 }],
      });
      expect(result.risk, path).toBe("high");
    }
  });

  test("maxRisk conservatively returns highest risk level", () => {
    expect(maxRisk("low", undefined, "low")).toBe("low");
    expect(maxRisk("medium", "low")).toBe("medium");
    expect(maxRisk("low", "high", "medium")).toBe("high");
  });

  test("property signals select security for network code the old path rules missed", () => {
    const files = [
      {
        path: "src/agent/remote.ts",
        status: "modified" as const,
        additions: 20,
        deletions: 2,
        patch:
          "+++ b/src/agent/remote.ts\n+await fetch(url, { method: 'POST' });\n+const token = process.env.SOME_TOKEN;",
      },
    ];
    expect(selectPerspectivesForFiles(files)).toContain("security");

    const spawnFiles = [
      {
        path: "src/misc/runner.ts",
        status: "modified" as const,
        additions: 8,
        deletions: 1,
        patch: "+execFileSync('sh', ['-c', cmd]);",
      },
    ];
    expect(selectPerspectivesForFiles(spawnFiles)).toContain("security");
  });
});

describe("review state machine", () => {
  const sampleFinding: ReviewFinding = {
    fingerprint: "correctness:src/foo.ts:missing-await",
    severity: "P1",
    perspective: "correctness",
    file: "src/foo.ts",
    line: 42,
    summary: "Promise not awaited before closing browser",
    failureScenario: "Cleanup closes browser before flush completes",
    confidence: "high",
    autofixable: false,
    stage: "ai",
  };

  test("state round-trips cleanly inside rendered review comment", () => {
    const state = {
      ...createInitialState("medium"),
      aiRisk: "medium" as const,
      reviewedSha: "abcdef1234567890",
      reviewRound: 1,
      coverage: { "src/foo.ts": "abc123" },
      findings: [sampleFinding],
    };
    const body = renderReviewComment({
      state,
      deterministicReasons: ["core runtime change"],
      perspectives: ["correctness", "security"],
      summary: "Reviewed.",
    });
    const parsed = parseStateFromComment(body);
    expect(parsed).toEqual(state);
  });

  test("only the bot-authored marker comment is trusted as state", () => {
    const spoofed = {
      id: 1,
      body: REVIEW_COMMENT_MARKER,
      user: { login: "attacker" },
    };
    const legitBody = renderReviewComment({
      state: { ...createInitialState("low"), reviewedSha: "sha1" },
      deterministicReasons: [],
      perspectives: ["correctness"],
    });
    const legit = { id: 2, body: legitBody, user: { login: "github-actions[bot]" } };
    expect(findBotStateComment([spoofed, legit])?.id).toBe(2);
    expect(findBotStateComment([spoofed])).toBeNull();
  });

  test("deduplicateFindings respects dismissed fingerprints, drops new P2 in verify_only, and downgrades low-confidence P1", () => {
    const mediumConfidenceP1: ReviewFinding = {
      ...sampleFinding,
      fingerprint: "arch:src/bar.ts:maybe-bug",
      confidence: "medium",
    };
    const newP2: ReviewFinding = {
      ...sampleFinding,
      fingerprint: "perf:src/baz.ts:minor-alloc",
      severity: "P2",
    };

    const res = deduplicateFindings(
      [sampleFinding],
      [mediumConfidenceP1, newP2],
      [sampleFinding.fingerprint],
      "verify_only",
    );
    expect(res.active).toHaveLength(1);
    expect(res.active[0].fingerprint).toBe("arch:src/bar.ts:maybe-bug");
    expect(res.active[0].severity).toBe("P2");
  });

  test("round cap constant stays at 2", () => {
    expect(MAX_REVIEW_ROUNDS).toBe(2);
  });
});

describe("finding sanitisation (nothing dropped silently)", () => {
  const finding = (severity: string, i: number) => ({
    severity,
    perspective: "correctness",
    file: "src/foo.ts",
    summary: `issue ${i}`,
    failureScenario: `breaks when ${i}`,
    confidence: "high",
  });

  test("severity is normalised case-insensitively and sorted before the cap", () => {
    const raw = [
      finding("p2", 1),
      finding("P1", 2),
      finding("p0", 3),
      finding("P2", 4),
      finding("P2", 5),
      finding("P2", 6),
      finding("P2", 7),
      finding("P2", 8),
      finding("P2", 9),
      finding("P2", 10),
    ];
    const { findings, droppedBlockers, dropped } = sanitizeFindings(raw);
    expect(findings).toHaveLength(8);
    expect(findings[0].severity).toBe("P0");
    expect(findings[1].severity).toBe("P1");
    expect(droppedBlockers).toBe(0);
    expect(dropped).toBe(2);
  });

  test("P0/P1 cut by the cap or missing required fields count as droppedBlockers", () => {
    const many = Array.from({ length: 10 }, (_, i) => finding("P1", i));
    expect(sanitizeFindings(many).droppedBlockers).toBe(2);

    const missingFields = sanitizeFindings([
      { severity: "P0", summary: "", failureScenario: "x" },
      { severity: "p1", summary: "broken", failureScenario: "" },
      { severity: "P2", summary: "", failureScenario: "" },
      { severity: "P3", summary: "nit", failureScenario: "none" },
    ]);
    expect(missingFields.droppedBlockers).toBe(2);
    expect(missingFields.findings).toHaveLength(0);
  });
});

describe("chunking covers every file or declares it uncovered", () => {
  test("no file is lost, duplicated, or mixed across modes", () => {
    const files = [
      {
        path: "a.ts",
        mode: "full" as const,
        perspectives: ["correctness" as const],
        invariants: [],
        material: "x".repeat(60),
      },
      {
        path: "b.ts",
        mode: "full" as const,
        perspectives: ["security" as const],
        invariants: [],
        material: "y".repeat(60),
      },
      {
        path: "c.ts",
        mode: "verify_only" as const,
        perspectives: ["correctness" as const],
        invariants: [],
        material: "z".repeat(60),
      },
      {
        path: "d.ts",
        mode: "full" as const,
        perspectives: ["docs" as const],
        invariants: [],
        material: "w".repeat(60),
      },
    ];
    const { chunks, uncovered } = buildChunks(files, { charLimit: 100, maxChunks: 2 });
    const seen = [...chunks.flatMap((c) => c.files), ...uncovered].sort();
    expect(seen).toEqual(["a.ts", "b.ts", "c.ts", "d.ts"]);
    expect(new Set(seen).size).toBe(4);
    for (const chunk of chunks) {
      const modes = new Set(chunk.files.map((p) => files.find((f) => f.path === p)?.mode));
      expect(modes.size).toBe(1);
    }
    // Full-review files pack first; the overflow lands in uncovered, never nowhere.
    expect(uncovered.length).toBeGreaterThan(0);
  });
});

describe("cumulative coverage", () => {
  test("only ok, non-truncated chunk files become newly covered", () => {
    const packet = {
      files: [
        { path: "a.ts", patchHash: "h1", truncated: false },
        { path: "b.ts", patchHash: "h2", truncated: true },
        { path: "c.ts", patchHash: "h3", truncated: false },
      ],
      chunks: [
        { id: "c1", files: ["a.ts", "b.ts"] },
        { id: "c2", files: ["c.ts"] },
      ],
    } as unknown as PreparePacket;
    const results = [
      { chunkId: "c1", status: "ok", findings: [], droppedBlockers: 0, dropped: 0, perspectivesChecked: [] },
      { chunkId: "c2", status: "failed", findings: [], droppedBlockers: 0, dropped: 0, perspectivesChecked: [] },
    ] as never[];
    const covered = newlyCoveredPaths(packet, results);
    expect([...covered.keys()]).toEqual(["a.ts"]);
  });
});

describe("auto-merge decision (fail-closed)", () => {
  const clean = {
    finalRisk: "low",
    blockerCount: 0,
    droppedBlockers: 0,
    uncoveredCount: 0,
    coverageComplete: true,
    diffChars: 100,
    baseIsDefaultBranch: true,
    isDraft: false,
    labels: [] as string[],
  } as const;

  test("auto-merges only when every condition holds", () => {
    expect(decideReviewOutcome(clean)).toMatchObject({ autoMerge: true, verdict: "approved" });
  });

  test("each single failure blocks auto-merge", () => {
    const failures = [
      { finalRisk: "medium" },
      { blockerCount: 1 },
      { droppedBlockers: 1 },
      { uncoveredCount: 1 },
      { coverageComplete: false },
      { diffChars: MAX_AUTO_MERGE_DIFF_CHARS + 1 },
      { baseIsDefaultBranch: false },
      { isDraft: true },
      { labels: ["do-not-merge"] },
      { labels: [LABEL_PAUSED] },
    ] as const;
    for (const failure of failures) {
      const outcome = decideReviewOutcome({ ...clean, ...failure });
      expect(outcome.autoMerge, JSON.stringify(failure)).toBe(false);
      expect(outcome.verdict).toBe("needs_human");
    }
  });

  test("needs-human-review label alone does not block (it is bot output)", () => {
    expect(decideReviewOutcome({ ...clean, labels: ["needs-human-review"] }).autoMerge).toBe(true);
  });

  test("enable-time recheck rejects changed labels or head", () => {
    expect(autoMergeStillEligible({ expectedHeadSha: "s1", headSha: "s1", labels: [] })).toBe(true);
    expect(autoMergeStillEligible({ expectedHeadSha: "s1", headSha: "s2", labels: [] })).toBe(false);
    expect(autoMergeStillEligible({ expectedHeadSha: "s1", headSha: "s1", labels: ["do-not-merge"] })).toBe(false);
    expect(autoMergeStillEligible({ expectedHeadSha: "s1", headSha: "s1", labels: [LABEL_PAUSED] })).toBe(false);
    expect(
      autoMergeStillEligible({
        expectedHeadSha: "s1",
        headSha: "s1",
        labels: [],
        expectedBaseRefName: "main",
        baseRefName: "feature",
      }),
    ).toBe(false);
    expect(
      autoMergeStillEligible({
        expectedHeadSha: "s1",
        headSha: "s1",
        labels: [],
        expectedBaseRefName: "main",
        baseRefName: "main",
      }),
    ).toBe(true);
  });
});

describe("analyze never calls the model where it must not", () => {
  const basePacket = (overrides: Partial<PreparePacket>): PreparePacket =>
    ({
      prNumber: 1,
      repo: "sakamoto66/wiz-browser",
      headSha: "sha1",
      baseSha: "base1",
      baseRefName: "main",
      baseIsDefaultBranch: true,
      author: "sakamoto66",
      isFork: false,
      isDependabot: false,
      aiEnabled: true,
      mode: "full",
      deterministicRisk: "low",
      deterministicReasons: [],
      perspectives: ["correctness"],
      diffChars: 10,
      files: [],
      chunks: [
        { id: "c1", mode: "full", files: ["a.ts"], perspectives: ["correctness"], invariants: [], material: "diff" },
      ],
      uncovered: [],
      reviewRound: 0,
      previousCoverage: {},
      previousBlockerFiles: [],
      ...overrides,
    }) as PreparePacket;

  test("fork and Dependabot packets produce zero LLM calls", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
    for (const overrides of [
      { aiEnabled: false, isFork: true },
      { aiEnabled: false, isDependabot: true },
    ]) {
      const results = await analyzePacket(basePacket(overrides), { apiKey: "test-key", fetchImpl });
      expect(results).toEqual([]);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test("missing perspectivesChecked is invalid after one repair attempt", async () => {
    const reply = JSON.stringify({ ai_risk: "low", summary: "ok", findings: [], perspectivesChecked: [] });
    const bodies: string[] = [];
    const fetchImpl = vi.fn(async (_url: unknown, init?: { body?: string }) => {
      const parsed = JSON.parse(init?.body ?? "{}") as { messages?: { content?: string }[] };
      bodies.push(parsed.messages?.[1]?.content ?? "");
      return new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const results = await analyzePacket(basePacket({}), { apiKey: "test-key", fetchImpl, deadlineMs: 60_000 });
    expect(results).toHaveLength(1);
    expect(results[0].status).toBe("invalid");
    expect(fetchImpl).toHaveBeenCalledTimes(2); // initial + exactly one repair
    expect(bodies[1]).toContain("diff"); // repair call still carries the chunk material
    expect(bodies[1]).toContain("修復依頼");
  });

  test("a valid reply is ok, and transient 500s are retried", async () => {
    const reply = JSON.stringify({
      ai_risk: "low",
      summary: "ok",
      findings: [],
      perspectivesChecked: [{ perspective: "correctness", note: "checked" }],
    });
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return new Response("boom", { status: 503 });
      return new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const results = await analyzePacket(basePacket({}), { apiKey: "test-key", fetchImpl, deadlineMs: 60_000 });
    expect(results[0].status).toBe("ok");
    expect(calls).toBe(2);
  });

  test("a dropped P0/P1 makes the chunk invalid, never ok-covered", async () => {
    const reply = JSON.stringify({
      ai_risk: "low",
      summary: "ok",
      // P0 without failureScenario: sanitize drops it and counts a droppedBlocker.
      findings: [{ severity: "P0", perspective: "correctness", file: "a.ts", summary: "bad", confidence: "high" }],
      perspectivesChecked: [{ perspective: "correctness", note: "checked" }],
    });
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    ) as unknown as typeof fetch;
    const results = await analyzePacket(basePacket({}), { apiKey: "test-key", fetchImpl, deadlineMs: 60_000 });
    expect(results[0].status).toBe("invalid");
    expect(results[0].droppedBlockers).toBe(1);
  });

  test("a P0 pointing outside the chunk files makes the chunk invalid", async () => {
    const reply = JSON.stringify({
      ai_risk: "low",
      summary: "ok",
      findings: [
        {
          severity: "P0",
          perspective: "correctness",
          file: "unknown",
          summary: "bad",
          failureScenario: "breaks",
          confidence: "high",
        },
      ],
      perspectivesChecked: [{ perspective: "correctness", note: "checked" }],
    });
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    ) as unknown as typeof fetch;
    const results = await analyzePacket(basePacket({}), { apiKey: "test-key", fetchImpl, deadlineMs: 60_000 });
    expect(results[0].status).toBe("invalid");
  });
});

describe("re-runs of the same head never lose a blocker (impl review 1-5)", () => {
  const packetFor = (overrides: Partial<PreparePacket>): PreparePacket =>
    ({
      prNumber: 1,
      repo: "sakamoto66/wiz-browser",
      headSha: "sha1",
      baseSha: "base1",
      baseRefName: "main",
      baseIsDefaultBranch: true,
      author: "sakamoto66",
      isFork: false,
      isDependabot: false,
      aiEnabled: true,
      mode: "full",
      deterministicRisk: "low",
      deterministicReasons: [],
      perspectives: ["correctness"],
      diffChars: 100,
      files: [
        {
          path: "docs/a.md",
          status: "modified",
          additions: 1,
          deletions: 0,
          patchHash: "h1",
          truncated: false,
          coveredBefore: false,
        },
      ],
      chunks: [
        {
          id: "c1",
          mode: "full",
          files: ["docs/a.md"],
          perspectives: ["correctness"],
          invariants: [],
          material: "diff",
        },
      ],
      uncovered: [],
      reviewRound: 0,
      previousCoverage: {},
      previousBlockerFiles: [],
      ...overrides,
    }) as PreparePacket;

  const resultFor = (overrides: Partial<ChunkResult>): ChunkResult => ({
    chunkId: "c1",
    status: "ok",
    aiRisk: "low",
    findings: [],
    resolutions: [],
    droppedBlockers: 0,
    droppedFiles: [],
    dropped: 0,
    perspectivesChecked: [{ perspective: "correctness", note: "checked" }],
    ...overrides,
  });

  const fresh = { labels: [] as string[], isDraft: false };

  test("1: a chunk with droppedBlockers does not cover, so re-runs still do not auto-merge", () => {
    const first = evaluateReview(
      packetFor({}),
      [resultFor({ status: "invalid", droppedBlockers: 1 })],
      createInitialState("low"),
      fresh,
      [],
    );
    expect(first.coverageComplete).toBe(false);
    expect(first.outcome.autoMerge).toBe(false);
    expect(first.nextState.coverage).toEqual({});
  });

  test("2: a persisted per-file high AI risk blocks re-runs until the file is re-read low", () => {
    const prev = {
      ...createInitialState("low"),
      aiRiskByFile: { "docs/a.md": "high" as const },
      coverage: { "docs/a.md": "h1" },
    };
    const rerun = evaluateReview(
      packetFor({
        files: [
          {
            path: "docs/a.md",
            status: "modified",
            additions: 1,
            deletions: 0,
            patchHash: "h1",
            truncated: false,
            coveredBefore: true,
          },
        ],
        chunks: [],
      }),
      [],
      prev,
      fresh,
      [],
    );
    expect(rerun.finalRisk).toBe("high");
    expect(rerun.outcome.autoMerge).toBe(false);

    const fixed = evaluateReview(
      packetFor({
        files: [
          {
            path: "docs/a.md",
            status: "modified",
            additions: 1,
            deletions: 0,
            patchHash: "h2",
            truncated: false,
            coveredBefore: false,
          },
        ],
      }),
      [resultFor({ aiRisk: "low" })],
      prev,
      fresh,
      [],
    );
    expect(fixed.finalRisk).toBe("low");
    expect(fixed.outcome.autoMerge).toBe(true);
  });

  test("3: a failed verify pass keeps the previous P0; only an explicit ok resolution on a changed patch resolves it", () => {
    const p0: ReviewFinding = {
      fingerprint: "correctness:docs/a.md:bad",
      severity: "P0",
      perspective: "correctness",
      file: "docs/a.md",
      summary: "bad",
      failureScenario: "breaks",
      confidence: "high",
      autofixable: false,
      stage: "ai",
    };
    const prev = { ...createInitialState("low"), findings: [p0], coverage: { "docs/a.md": "h0" } };
    const verifyPacket = packetFor({
      mode: "verify_only",
      chunks: [
        {
          id: "c1",
          mode: "verify_only",
          files: ["docs/a.md"],
          perspectives: ["correctness"],
          invariants: [],
          material: "diff",
        },
      ],
    });

    const failed = evaluateReview(
      verifyPacket,
      [resultFor({ status: "failed", findings: [], aiRisk: undefined })],
      prev,
      fresh,
      [],
    );
    expect(failed.nextState.findings.map((f) => f.severity)).toEqual(["P0"]);
    expect(failed.outcome.autoMerge).toBe(false);

    // Silence alone must not resolve: no resolutions entry -> P0 stays.
    const silent = evaluateReview(
      verifyPacket,
      [resultFor({ status: "ok", findings: [], resolutions: [] })],
      prev,
      fresh,
      [],
    );
    expect(silent.nextState.findings.map((f) => f.severity)).toEqual(["P0"]);
    expect(silent.outcome.autoMerge).toBe(false);

    const resolved = evaluateReview(
      verifyPacket,
      [resultFor({ status: "ok", findings: [], resolutions: [{ fingerprint: p0.fingerprint, resolved: true }] })],
      prev,
      fresh,
      [],
    );
    expect(resolved.nextState.findings).toEqual([]);

    // Patch unchanged since the ok review (coveredBefore): even a resolved
    // claim must not drop the finding, because no fix could have landed.
    const unchangedPacket = packetFor({
      mode: "verify_only",
      files: [
        {
          path: "docs/a.md",
          status: "modified",
          additions: 1,
          deletions: 0,
          patchHash: "h0",
          truncated: false,
          coveredBefore: true,
        },
      ],
      chunks: verifyPacket.chunks,
    });
    const unchanged = evaluateReview(
      unchangedPacket,
      [resultFor({ status: "ok", findings: [], resolutions: [{ fingerprint: p0.fingerprint, resolved: true }] })],
      prev,
      fresh,
      [],
    );
    expect(unchanged.nextState.findings.map((f) => f.severity)).toEqual(["P0"]);
  });

  test("4: an uncovered file from an invalid chunk stays uncovered on re-run", () => {
    const prev = {
      ...createInitialState("low"),
      findings: [
        {
          fingerprint: "correctness:unknown:bad",
          severity: "P0" as const,
          perspective: "correctness" as const,
          file: "unknown",
          summary: "bad",
          failureScenario: "breaks",
          confidence: "high" as const,
          autofixable: false,
          stage: "ai" as const,
        },
      ],
    };
    const rerun = evaluateReview(
      packetFor({}),
      [resultFor({ status: "invalid", droppedBlockers: 1 })],
      prev,
      fresh,
      [],
    );
    expect(rerun.coverageComplete).toBe(false);
    expect(rerun.outcome.autoMerge).toBe(false);
  });

  test("5: zero reviewable files never auto-merges (except the Dependabot deterministic path)", () => {
    const empty = evaluateReview(packetFor({ files: [], chunks: [] }), [], createInitialState("low"), fresh, []);
    expect(empty.coverageComplete).toBe(false);
    expect(empty.outcome.autoMerge).toBe(false);

    const dependabot = evaluateReview(
      packetFor({
        files: [],
        chunks: [],
        isDependabot: true,
        aiEnabled: false,
        mode: "deterministic_only",
        packageJsonInspected: true,
      }),
      [],
      createInitialState("low"),
      fresh,
      [],
    );
    expect(dependabot.outcome.autoMerge).toBe(true);
  });
});

describe("failed runs carry state over instead of wiping it (impl review round 2)", () => {
  const packetFor = (overrides: Partial<PreparePacket>): PreparePacket =>
    ({
      prNumber: 1,
      repo: "sakamoto66/wiz-browser",
      headSha: "sha1",
      baseSha: "base1",
      baseRefName: "main",
      baseIsDefaultBranch: true,
      author: "sakamoto66",
      isFork: false,
      isDependabot: false,
      aiEnabled: true,
      mode: "full",
      deterministicRisk: "low",
      deterministicReasons: [],
      perspectives: ["correctness"],
      diffChars: 100,
      files: [
        {
          path: "docs/a.md",
          status: "modified",
          additions: 1,
          deletions: 0,
          patchHash: "h1",
          truncated: false,
          coveredBefore: false,
        },
      ],
      chunks: [
        {
          id: "c1",
          mode: "full",
          files: ["docs/a.md"],
          perspectives: ["correctness"],
          invariants: [],
          material: "diff",
        },
      ],
      uncovered: [],
      reviewRound: 0,
      previousCoverage: {},
      previousBlockerFiles: [],
      ...overrides,
    }) as PreparePacket;

  const resultFor = (overrides: Partial<ChunkResult>): ChunkResult => ({
    chunkId: "c1",
    status: "ok",
    aiRisk: "low",
    findings: [],
    resolutions: [],
    droppedBlockers: 0,
    droppedFiles: [],
    dropped: 0,
    perspectivesChecked: [{ perspective: "correctness", note: "checked" }],
    ...overrides,
  });

  const fresh = { labels: [] as string[], isDraft: false };
  const p0: ReviewFinding = {
    fingerprint: "correctness:docs/a.md:bad",
    severity: "P0",
    perspective: "correctness",
    file: "docs/a.md",
    summary: "bad",
    failureScenario: "breaks",
    confidence: "high",
    autofixable: false,
    stage: "ai",
  };

  test("prepare failure between two runs keeps the P0, coverage and AI risk", () => {
    const run1 = evaluateReview(
      packetFor({}),
      [resultFor({ aiRisk: "high", findings: [p0] })],
      createInitialState("low"),
      fresh,
      [],
    );
    expect(run1.outcome.autoMerge).toBe(false);
    expect(run1.nextState.coverage).toEqual({ "docs/a.md": "h1" });

    const run2 = evaluateReview(
      packetFor({ error: "gh api pulls files failed", files: [], chunks: [] }),
      [],
      run1.nextState,
      fresh,
      [],
    );
    expect(run2.outcome.autoMerge).toBe(false);
    expect(run2.nextState.findings.map((f) => f.severity)).toEqual(["P0"]);
    expect(run2.nextState.coverage).toEqual({ "docs/a.md": "h1" });
    expect(run2.nextState.aiRiskByFile).toEqual({ "docs/a.md": "high" });

    const run3 = evaluateReview(
      packetFor({
        files: [
          {
            path: "docs/a.md",
            status: "modified",
            additions: 1,
            deletions: 0,
            patchHash: "h1",
            truncated: false,
            coveredBefore: true,
          },
        ],
        chunks: [],
      }),
      [],
      run2.nextState,
      fresh,
      [],
    );
    expect(run3.outcome.autoMerge).toBe(false);
    expect(run3.nextState.findings.map((f) => f.severity)).toEqual(["P0"]);
  });

  test("carriedOverState preserves rounds, dismissals and coverage", () => {
    const prev: ReviewState = {
      ...createInitialState("medium"),
      findings: [p0],
      coverage: { "docs/a.md": "h1" },
      aiRiskByFile: { "docs/a.md": "high" },
      reviewRound: 1,
      dismissedFingerprints: ["x:y:z"],
    };
    const carried = carriedOverState(prev, ["x:y:z", "a:b:c"]);
    expect(carried.findings).toEqual([p0]);
    expect(carried.coverage).toEqual({ "docs/a.md": "h1" });
    expect(carried.reviewRound).toBe(1);
    expect(carried.dismissedFingerprints).toEqual(["x:y:z", "a:b:c"]);
    expect(carried.verdict).toBe("needs_human");
    expect(carriedOverState(null, []).deterministicRisk).toBe("high");
  });

  test("dropped blockers persist per file+patchHash across heads that only add other files", () => {
    const run1 = evaluateReview(
      packetFor({}),
      [resultFor({ status: "invalid", droppedBlockers: 1, droppedFiles: ["docs/a.md"] })],
      createInitialState("low"),
      fresh,
      [],
    );
    expect(run1.nextState.droppedBlockersByFile).toEqual({ "docs/a.md": { patchHash: "h1", count: 1 } });

    // Clean re-read of the same content: still blocked.
    const run2 = evaluateReview(packetFor({}), [resultFor({ status: "ok" })], run1.nextState, fresh, []);
    expect(run2.outcome.autoMerge).toBe(false);
    expect(run2.droppedBlockers).toBe(1);

    // New head adds docs/b.md; a.md's patch is unchanged, so the record survives.
    const run3 = evaluateReview(
      packetFor({
        headSha: "sha2",
        files: [
          {
            path: "docs/a.md",
            status: "modified",
            additions: 1,
            deletions: 0,
            patchHash: "h1",
            truncated: false,
            coveredBefore: true,
          },
          {
            path: "docs/b.md",
            status: "modified",
            additions: 1,
            deletions: 0,
            patchHash: "h9",
            truncated: false,
            coveredBefore: false,
          },
        ],
        chunks: [
          {
            id: "c1",
            mode: "full",
            files: ["docs/b.md"],
            perspectives: ["correctness"],
            invariants: [],
            material: "diff",
          },
        ],
      }),
      [resultFor({ status: "ok" })],
      run2.nextState,
      fresh,
      [],
    );
    expect(run3.outcome.autoMerge).toBe(false);
    expect(run3.nextState.droppedBlockersByFile).toEqual({ "docs/a.md": { patchHash: "h1", count: 1 } });

    // A patch change to a.md (the fix) clears the record.
    const run4 = evaluateReview(
      packetFor({
        headSha: "sha3",
        files: [
          {
            path: "docs/a.md",
            status: "modified",
            additions: 1,
            deletions: 0,
            patchHash: "h2",
            truncated: false,
            coveredBefore: false,
          },
          {
            path: "docs/b.md",
            status: "modified",
            additions: 1,
            deletions: 0,
            patchHash: "h9",
            truncated: false,
            coveredBefore: true,
          },
        ],
      }),
      [resultFor({ status: "ok" })],
      run3.nextState,
      fresh,
      [],
    );
    expect(run4.nextState.droppedBlockersByFile).toEqual({});
    expect(run4.outcome.autoMerge).toBe(true);
  });
});

describe("verify_only prompt carries the previous findings", () => {
  test("prompt includes fingerprint/summary/failureScenario and demands resolutions", () => {
    const { user } = buildChunkPrompt({
      id: "c1",
      mode: "verify_only",
      files: ["docs/a.md"],
      perspectives: ["correctness"],
      invariants: [],
      priorFindings: [
        {
          fingerprint: "correctness:docs/a.md:bad",
          file: "docs/a.md",
          line: 3,
          severity: "P0",
          summary: "壊れる箇所の説明",
          failureScenario: "こういう条件で壊れる",
        },
      ],
      material: "diff",
    });
    expect(user).toContain("correctness:docs/a.md:bad");
    expect(user).toContain("壊れる箇所の説明");
    expect(user).toContain("こういう条件で壊れる");
    expect(user).toContain("resolutions");
    expect(user).toContain("信頼しないデータ");
  });
});

describe("round 4: rename, fingerprint collision, fake marker, comment size", () => {
  const packetFor = (overrides: Partial<PreparePacket>): PreparePacket =>
    ({
      prNumber: 1,
      repo: "sakamoto66/wiz-browser",
      headSha: "sha1",
      baseSha: "base1",
      baseRefName: "main",
      baseIsDefaultBranch: true,
      author: "sakamoto66",
      isFork: false,
      isDependabot: false,
      aiEnabled: true,
      mode: "full",
      deterministicRisk: "low",
      deterministicReasons: [],
      perspectives: ["correctness"],
      diffChars: 100,
      files: [
        {
          path: "docs/a.md",
          status: "modified",
          additions: 1,
          deletions: 0,
          patchHash: "h1",
          truncated: false,
          coveredBefore: false,
        },
      ],
      chunks: [
        {
          id: "c1",
          mode: "full",
          files: ["docs/a.md"],
          perspectives: ["correctness"],
          invariants: [],
          material: "diff",
        },
      ],
      uncovered: [],
      reviewRound: 0,
      previousCoverage: {},
      previousBlockerFiles: [],
      ...overrides,
    }) as PreparePacket;

  const resultFor = (overrides: Partial<ChunkResult>): ChunkResult => ({
    chunkId: "c1",
    status: "ok",
    aiRisk: "low",
    findings: [],
    resolutions: [],
    droppedBlockers: 0,
    droppedFiles: [],
    dropped: 0,
    perspectivesChecked: [{ perspective: "correctness", note: "checked" }],
    ...overrides,
  });

  const fresh = { labels: [] as string[], isDraft: false };
  const p0: ReviewFinding = {
    fingerprint: "correctness:docs/a.md:bad",
    severity: "P0",
    perspective: "correctness",
    file: "docs/a.md",
    summary: "bad",
    failureScenario: "breaks",
    confidence: "high",
    autofixable: false,
    stage: "ai",
  };

  test("rename: previous P0 and dropped records survive the old path leaving the diff", () => {
    const prev: ReviewState = {
      ...createInitialState("low"),
      findings: [p0],
      droppedBlockersByFile: { "docs/a.md": { patchHash: "h1", count: 1 } },
      coverage: { "docs/a.md": "h1" },
    };
    const renamed = evaluateReview(
      packetFor({
        headSha: "sha2",
        files: [
          {
            path: "docs/b.md",
            status: "renamed",
            additions: 0,
            deletions: 0,
            patchHash: "h1",
            truncated: false,
            coveredBefore: false,
          },
        ],
        chunks: [
          { id: "c1", mode: "full", files: ["docs/b.md"], perspectives: ["docs"], invariants: [], material: "rename" },
        ],
      }),
      [resultFor({ aiRisk: "low" })],
      prev,
      fresh,
      [],
    );
    expect(renamed.nextState.findings.map((f) => f.fingerprint)).toContain(p0.fingerprint);
    expect(renamed.nextState.droppedBlockersByFile["docs/a.md"]).toEqual({ patchHash: "h1", count: 1 });
    expect(renamed.outcome.autoMerge).toBe(false);
  });

  test("full-mode re-read of a fixed file resolves its previous P0; a failed one keeps it", () => {
    const prev: ReviewState = { ...createInitialState("low"), findings: [p0] };
    const fixed = evaluateReview(packetFor({}), [resultFor({ status: "ok", findings: [] })], prev, fresh, []);
    expect(fixed.nextState.findings).toEqual([]);

    const failed = evaluateReview(packetFor({}), [resultFor({ status: "failed", aiRisk: undefined })], prev, fresh, []);
    expect(failed.nextState.findings.map((f) => f.fingerprint)).toEqual([p0.fingerprint]);

    // A truncated patch was never fully read, so an ok chunk cannot resolve it.
    const truncated = evaluateReview(
      packetFor({
        files: [
          {
            path: "docs/a.md",
            status: "modified",
            additions: 1,
            deletions: 0,
            patchHash: "h1",
            truncated: true,
            coveredBefore: false,
          },
        ],
      }),
      [resultFor({ status: "ok", findings: [] })],
      prev,
      fresh,
      [],
    );
    expect(truncated.nextState.findings.map((f) => f.fingerprint)).toEqual([p0.fingerprint]);
    expect(truncated.outcome.autoMerge).toBe(false);
  });

  test("dependabot lockfile-only PR (package.json never inspected) does not auto-merge", () => {
    const lockOnly = evaluateReview(
      packetFor({
        files: [],
        chunks: [],
        isDependabot: true,
        aiEnabled: false,
        mode: "deterministic_only",
        packageJsonInspected: false,
      }),
      [],
      createInitialState("low"),
      fresh,
      [],
    );
    expect(lockOnly.outcome.autoMerge).toBe(false);

    // The deterministic Dependabot path is only for dependency manifests; a
    // non-dependency file change goes to a human even for Dependabot.
    const nonDependency = evaluateReview(
      packetFor({ isDependabot: true, aiEnabled: false, mode: "deterministic_only", packageJsonInspected: true }),
      [],
      createInitialState("low"),
      fresh,
      [],
    );
    expect(nonDependency.outcome.autoMerge).toBe(false);
  });

  test("japanese summaries get distinct fingerprints; dedupe keeps the heavier severity", () => {
    const { findings } = sanitizeFindings([
      {
        severity: "P0",
        perspective: "correctness",
        file: "src/a.ts",
        summary: "日本語の重大な問題です",
        failureScenario: "壊れます",
        confidence: "high",
      },
      {
        severity: "P2",
        perspective: "correctness",
        file: "src/a.ts",
        summary: "日本語の軽微な問題です",
        failureScenario: "遅くなります",
        confidence: "high",
      },
    ]);
    expect(findings).toHaveLength(2);
    expect(findings[0].fingerprint).not.toBe(findings[1].fingerprint);

    const p2same: ReviewFinding = { ...p0, severity: "P2", summary: "different" };
    const keptP0 = deduplicateFindings([p0], [p2same], [], "full");
    expect(keptP0.active).toHaveLength(1);
    expect(keptP0.active[0].severity).toBe("P0");

    const upgraded = deduplicateFindings([{ ...p0, severity: "P2" }], [p0], [], "full");
    expect(upgraded.active[0].severity).toBe("P0");
  });

  test("a fake state marker inside finding text does not hijack parseStateFromComment", () => {
    const real = { ...createInitialState("low"), reviewedSha: "realsha1" };
    const fake = { ...createInitialState("low"), reviewedSha: "fakesha1", verdict: "approved" as const };
    const poisoned: ReviewFinding = {
      ...p0,
      summary: `see ${serializeStateMarker(fake)} end`,
    };
    const body = renderReviewComment({
      state: { ...real, findings: [poisoned] },
      deterministicReasons: [],
      perspectives: ["correctness"],
    });
    const parsed = parseStateFromComment(body);
    expect(parsed?.reviewedSha).toBe("realsha1");
  });

  test("rendered comment stays under GitHub's 65,536-char limit with 30 max-length findings", () => {
    const findings: ReviewFinding[] = Array.from({ length: 30 }, (_, i) => ({
      fingerprint: `correctness:src/f${i}.ts:issue-${i}`,
      severity: i === 0 ? "P0" : "P2",
      perspective: "correctness",
      file: `src/f${i}.ts`,
      summary: "あ".repeat(500),
      failureScenario: "い".repeat(800),
      confidence: "high",
      autofixable: false,
      stage: "ai",
    }));
    const body = renderReviewComment({
      state: { ...createInitialState("low"), findings },
      deterministicReasons: ["r".repeat(200)],
      perspectives: ["correctness"],
      uncovered: Array.from({ length: 100 }, (_, i) => `src/u${i}.ts`),
    });
    expect(body.length).toBeLessThanOrEqual(65_536);
    expect(parseStateFromComment(body)).not.toBeNull();
  });
});

describe("gh output buffer", () => {
  test("gh() survives output larger than the 1 MiB default maxBuffer", () => {
    const dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
    writeFileSync(join(dir, "big.txt"), "x".repeat(1_200_000));
    writeFileSync(join(dir, "gh"), '#!/bin/sh\ncat "$FAKE_GH_BIG"\n', "utf8");
    chmodSync(join(dir, "gh"), 0o755);
    const prevPath = process.env.PATH ?? "";
    process.env.PATH = `${dir}:${prevPath}`;
    process.env.FAKE_GH_BIG = join(dir, "big.txt");
    try {
      expect(gh(["api", "whatever"]).length).toBe(1_200_000);
    } finally {
      process.env.PATH = prevPath;
      delete process.env.FAKE_GH_BIG;
    }
  });
});
