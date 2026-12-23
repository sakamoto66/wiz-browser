/**
 * Offline unit tests for deterministic PR risk classification and the anti-infinite-loop state machine.
 */

import { describe, expect, test } from "vitest";
import { decideStage1Outcome, MAX_AUTO_MERGE_DIFF_CHARS } from "../scripts/review/outcome.ts";
import { classifyPrRisk, maxRisk } from "../scripts/review/risk.ts";
import {
  canApplyAutofix,
  canFinishInStage1,
  canStartStage1,
  canStartStage2,
  computeFinalVerdict,
  createInitialState,
  deduplicateFindings,
  isAutofixCommitMessage,
  isForbiddenAutofixPath,
  LABEL_DEEP_NEEDED,
  LABEL_GHA_FULL,
  LABEL_PAUSED,
  MAX_AUTOFIX_COMMITS,
  MAX_REVIEW_ROUNDS,
  parseStateFromComment,
  type ReviewFinding,
  renderReviewComment,
} from "../scripts/review/state.ts";

describe("deterministic PR risk classifier", () => {
  test("docs-only PR by owner is low risk and stays in Stage 1", () => {
    const res = classifyPrRisk({
      author: "sakamoto66",
      files: [
        { path: "docs/reference/tools.md", status: "modified", additions: 12, deletions: 4 },
        { path: "docs/reference/tools.ja.md", status: "modified", additions: 14, deletions: 4 },
      ],
    });
    expect(res.risk).toBe("low");
    expect(res.needsStage2).toBe(false);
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
    expect(res.needsStage2).toBe(false);
  });

  test("runtime dependency minor bump or sensitive path escalates to high risk", () => {
    const depBump = classifyPrRisk({
      author: "dependabot[bot]",
      files: [{ path: "package.json", status: "modified", additions: 1, deletions: 1 }],
      packageJsonBefore: JSON.stringify({ dependencies: { undici: "^8.12.3" } }),
      packageJsonAfter: JSON.stringify({ dependencies: { undici: "^8.13.0" } }),
    });
    expect(depBump.risk).toBe("high");
    expect(depBump.needsStage2).toBe(true);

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

  test("core runtime medium diff or skill edits are medium risk and route to Stage 2", () => {
    const coreEdit = classifyPrRisk({
      author: "sakamoto66",
      files: [{ path: "src/browser/settle.ts", status: "modified", additions: 60, deletions: 10 }],
    });
    expect(coreEdit.risk).toBe("medium");
    expect(coreEdit.needsStage2).toBe(true);
    expect(coreEdit.perspectives).toEqual(["correctness", "security", "architecture", "performance"]);

    const skillEdit = classifyPrRisk({
      author: "sakamoto66",
      files: [{ path: "skills/wiz-browser-site/SKILL.md", status: "modified", additions: 8, deletions: 2 }],
    });
    expect(skillEdit.risk).toBe("medium");
    expect(skillEdit.needsStage2).toBe(true);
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
});

describe("anti-infinite-loop state machine and safe autofix bounds", () => {
  const sampleFinding: ReviewFinding = {
    fingerprint: "correctness:src/foo.ts:missing-await",
    severity: "P1",
    perspective: "correctness",
    file: "src/foo.ts",
    line: 42,
    summary: "Promise not awaited before closing browser",
    failureScenario: "Cleanup closes browser before flush completes",
    confidence: "high",
    autofixable: true,
    stage: "stage2",
  };

  test("state round-trips cleanly inside rendered review comment", () => {
    const state = {
      ...createInitialState("medium"),
      stage1AiRisk: "medium" as const,
      stage1ReviewedSha: "abcdef1234567890",
      reviewRound: 1,
      findings: [sampleFinding],
    };
    const body = renderReviewComment({
      state,
      deterministicReasons: ["core runtime change"],
      perspectives: ["correctness", "security"],
      stage1Summary: "Screened and handed off to Stage 2.",
    });
    const parsed = parseStateFromComment(body);
    expect(parsed).toEqual(state);
  });

  test("Stage 1 does not auto-merge a truncated diff", () => {
    const review = { mode: "low_complete", risk: "low", blockerCount: 0, diffTruncated: false } as const;
    expect(canFinishInStage1(review)).toBe(true);
    expect(canFinishInStage1({ ...review, diffTruncated: true })).toBe(false);
  });

  test("Stage 1 skips on paused label, already-reviewed SHA, or [ai-autofix] commit", () => {
    const state = createInitialState("low");
    expect(canStartStage1(state, "sha1", [LABEL_PAUSED], "feat: x").allow).toBe(false);
    expect(canStartStage1(state, "sha1", [], "fix(ai-autofix): patch typo\n\nAI-Autofix: true").allow).toBe(false);
    expect(isAutofixCommitMessage("fix: [ai-autofix] handle null")).toBe(true);

    const reviewed = { ...state, stage1ReviewedSha: "sha1" };
    expect(canStartStage1(reviewed, "sha1", [], "feat: x").allow).toBe(false);
    expect(canStartStage1(reviewed, "sha1", [LABEL_GHA_FULL], "feat: x").mode).toBe("gha_full");
  });

  test("Stage 2 enforces Round 1 full -> Round 2 verify_only -> Round 3 hard stop", () => {
    const base = createInitialState("medium");
    expect(canStartStage2(base, "sha1", [LABEL_DEEP_NEEDED]).mode).toBe("full");
    expect(canStartStage2({ ...base, reviewRound: 1, stage2ReviewedSha: "sha1" }, "sha2", []).mode).toBe("verify_only");
    const capped = canStartStage2({ ...base, reviewRound: MAX_REVIEW_ROUNDS, stage2ReviewedSha: "sha2" }, "sha3", []);
    expect(capped.allow).toBe(false);
  });

  test("autofix enforces commit cap, file/line limits, and forbidden paths", () => {
    const state = createInitialState("medium");
    expect(canApplyAutofix(state, ["src/output.ts"], 10, 0).allow).toBe(true);
    expect(canApplyAutofix(state, ["src/output.ts"], 10, MAX_AUTOFIX_COMMITS).allow).toBe(false);
    expect(canApplyAutofix(state, ["tests/golden/cases.json"], 2, 0).allow).toBe(false);
    expect(canApplyAutofix(state, ["src/mcp/schemas.ts"], 2, 0).allow).toBe(false);
    expect(canApplyAutofix(state, [".github/workflows/check.yml"], 2, 0).allow).toBe(false);
    expect(canApplyAutofix(state, ["a", "b", "c", "d", "e", "f"], 10, 0).allow).toBe(false);
    expect(canApplyAutofix(state, ["src/output.ts"], 120, 0).allow).toBe(false);
    expect(isForbiddenAutofixPath("src/storage/auth.ts")).toBe(true);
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
      autofixable: false,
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
    expect(res.active[0].autofixable).toBe(false);
  });

  test("computeFinalVerdict allows auto-merge only when final risk is low, 0 blockers, reviewed, and CI green", () => {
    const cleanLow = {
      ...createInitialState("low"),
      stage1AiRisk: "low" as const,
      stage1ReviewedSha: "sha1",
    };
    const ok = computeFinalVerdict({
      state: cleanLow,
      labels: [],
      isDraft: false,
      ciAllGreen: true,
      headShaMatchesReviewed: true,
    });
    expect(ok.autoMergeEligible).toBe(true);
    expect(ok.needsHuman).toBe(false);
    expect(ok.verdict).toBe("approved");

    // AI cannot downgrade a deterministic medium PR to low.
    const downgradedAttempt = computeFinalVerdict({
      state: { ...createInitialState("medium"), stage1AiRisk: "low", stage2AiRisk: "low" },
      labels: [],
      isDraft: false,
      ciAllGreen: true,
      headShaMatchesReviewed: true,
    });
    expect(downgradedAttempt.finalRisk).toBe("medium");
    expect(downgradedAttempt.autoMergeEligible).toBe(false);
    expect(downgradedAttempt.needsHuman).toBe(true);
  });
});

describe("Stage 1 outcome decided by script", () => {
  const clean = {
    mode: "low_complete",
    risk: "low",
    blockerCount: 0,
    diffChars: 10,
    findingsReadable: true,
    isDraft: false,
    labels: [] as string[],
  } as const;

  test("auto-merges only a clean, low-risk review", () => {
    expect(decideStage1Outcome(clean)).toMatchObject({ autoMerge: true, verdict: "approved", needsStage2: false });
  });

  test("hands anything doubtful to Stage 2 without auto-merge", () => {
    const doubts = [
      { risk: "medium" },
      { blockerCount: 1 },
      { diffChars: MAX_AUTO_MERGE_DIFF_CHARS + 1 },
      { findingsReadable: false },
    ] as const;
    for (const doubt of doubts) {
      expect(decideStage1Outcome({ ...clean, ...doubt }), JSON.stringify(doubt)).toMatchObject({
        autoMerge: false,
        needsStage2: true,
        verdict: "pending",
      });
    }
  });

  test("never records approved for Draft, do-not-merge or an unfinished gha_full review", () => {
    for (const held of [{ isDraft: true }, { labels: ["do-not-merge"] }, { mode: "gha_full", risk: "high" }] as const) {
      expect(decideStage1Outcome({ ...clean, ...held }), JSON.stringify(held)).toMatchObject({
        autoMerge: false,
        verdict: "needs_human",
      });
    }
  });
});
