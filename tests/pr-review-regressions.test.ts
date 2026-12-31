/**
 * Regressions from the fifth review of #503. The publish script runs for real
 * against a fake `gh`; fetch is stubbed. No network, no real API.
 */

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { analyzePacket, type ChunkResult } from "../scripts/review/analyze.ts";
import { sanitizeFindings } from "../scripts/review/findings.ts";
import type { PreparePacket } from "../scripts/review/prepare.ts";
import { buildChunkPrompt } from "../scripts/review/prompts.ts";
import { evaluateReview } from "../scripts/review/publish.ts";
import { classifyPrRisk } from "../scripts/review/risk.ts";
import {
  collectDismissedFingerprints,
  createInitialState,
  deduplicateFindings,
  findLegacyStateComment,
  parseStateFromComment,
  type ReviewFinding,
  type ReviewState,
  renderReviewComment,
} from "../scripts/review/state.ts";

const finding: ReviewFinding = {
  fingerprint: "correctness:docs/a.md:aaaa",
  severity: "P0",
  perspective: "correctness",
  file: "docs/a.md",
  summary: "保存の待機が抜けている",
  failureScenario: "保存の途中で閉じると壊れる",
  confidence: "high",
  autofixable: false,
  stage: "ai",
};

const changed = (patchHash: string, coveredBefore = false) => ({
  path: "docs/a.md",
  status: "modified" as const,
  additions: 1,
  deletions: 1,
  patchHash,
  truncated: false,
  coveredBefore,
});

const packet = (overrides: Partial<PreparePacket> = {}): PreparePacket =>
  ({
    prNumber: 1,
    repo: "o/r",
    headSha: "h".repeat(40),
    baseRefName: "main",
    baseIsDefaultBranch: true,
    isFork: false,
    isDependabot: false,
    aiEnabled: true,
    mode: "full",
    deterministicRisk: "low",
    deterministicReasons: ["docs"],
    perspectives: ["docs"],
    diffChars: 10,
    files: [changed("h2")],
    chunks: [{ id: "c1", mode: "full", files: ["docs/a.md"], perspectives: ["docs"], invariants: [], material: "d" }],
    uncovered: [],
    ...overrides,
  }) as PreparePacket;

const result = (overrides: Partial<ChunkResult> = {}): ChunkResult => ({
  chunkId: "c1",
  status: "ok",
  aiRisk: "low",
  findings: [],
  resolutions: [],
  droppedBlockers: 0,
  droppedFiles: [],
  dropped: 0,
  perspectivesChecked: [],
  ...overrides,
});

const fresh = { labels: [] as string[], isDraft: false };

/** Runs `publish.ts publish` with a fake gh that records calls and reads the comment body from stdin. */
function publish(options: {
  results: ChunkResult[];
  labels?: string[];
  failEdit?: boolean;
  guardOnEnable?: boolean;
  failDisable?: boolean;
  stateComment?: string;
  failMerge?: boolean;
  paused?: boolean;
}) {
  const dir = mkdtempSync(join(tmpdir(), "review-publish-"));
  const gh = join(dir, "gh");
  writeFileSync(
    gh,
    `#!/usr/bin/env node
const fs=require("fs"),a=process.argv.slice(2),d=${JSON.stringify(dir)};
const log=(s)=>fs.appendFileSync(d+"/calls.log",s+"\\n");
if(a[0]==="pr"&&a[1]==="view"){ if(a.includes("--jq")) console.log("true"); else process.stdout.write(fs.readFileSync(d+"/pr.json","utf8")); }
else if(a[0]==="pr"){ log(a.join(" ")); if(a.includes("--disable-auto")&&${options.failDisable === true}) process.exit(1); if(a.includes("--auto")&&${options.failMerge === true}) process.exit(1); if(a.includes("--auto")&&${options.guardOnEnable === true}){ const pr=JSON.parse(fs.readFileSync(d+"/pr.json","utf8")); pr.labels.push({name:"do-not-merge"}); fs.writeFileSync(d+"/pr.json",JSON.stringify(pr)); } if(a[1]==="edit"&&${options.failEdit === true}) process.exit(1); }
else if(a[0]==="api"&&a.includes("-X")){ fs.writeFileSync(d+"/comment.json",fs.readFileSync(0,"utf8")); log("comment"); }
else process.stdout.write(fs.existsSync(d+"/comments.json")?fs.readFileSync(d+"/comments.json","utf8"):"[]");
`,
  );
  chmodSync(gh, 0o755);
  writeFileSync(
    join(dir, "pr.json"),
    JSON.stringify({
      headRefOid: "h".repeat(40),
      baseRefName: "main",
      isDraft: false,
      labels: (options.labels ?? []).map((name) => ({ name })),
    }),
  );
  writeFileSync(join(dir, "prepare.json"), JSON.stringify(packet({ paused: options.paused })));
  if (options.stateComment) {
    const comment = { id: 1, body: options.stateComment, user: { login: "github-actions[bot]" } };
    writeFileSync(join(dir, "comments.json"), JSON.stringify([comment]));
  }
  writeFileSync(join(dir, "results.json"), JSON.stringify({ results: options.results }));
  let failed = false;
  try {
    execFileSync(process.execPath, ["scripts/review/publish.ts", "publish"], {
      env: { PATH: `${dir}:${process.env.PATH}`, AI_REVIEW_WORKDIR: dir, REVIEW_MODE: "live" },
      stdio: "pipe",
    });
  } catch {
    failed = true;
  }
  const comment = join(dir, "comment.json");
  return {
    failed,
    calls: existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8") : "",
    body: existsSync(comment) ? (JSON.parse(readFileSync(comment, "utf8")) as { body: string }).body : "",
  };
}

describe("publish side effects", () => {
  test("a long Japanese comment is posted (not passed as one argument)", () => {
    const findings = Array.from({ length: 30 }, (_, i) => ({
      ...finding,
      fingerprint: `correctness:docs/a.md:${i}`,
      summary: "あ".repeat(500),
      failureScenario: "い".repeat(800),
    }));
    const run = publish({ results: [result({ findings })] });
    expect(run.failed).toBe(false);
    expect(Buffer.byteLength(run.body)).toBeGreaterThan(131_072);
  });

  test("an auto-merge enabled by an earlier approval is revoked when the re-run finds a blocker", () => {
    const run = publish({ results: [result({ findings: [finding] })], labels: ["ai-review:approved"] });
    expect(run.calls).toContain("pr merge 1 --disable-auto");
  });

  test("do-not-merge added while auto-merge is being enabled turns it off again", () => {
    const run = publish({ results: [result()], guardOnEnable: true });
    expect(run.calls).toContain("pr merge 1 --auto");
    expect(run.calls).toContain("pr merge 1 --disable-auto");
  });

  test("the state comment is saved even when the label edit fails", () => {
    const run = publish({ results: [result({ findings: [finding] })], failEdit: true });
    expect(run.body).toContain(finding.fingerprint);
    expect(run.failed).toBe(true);
  });
});

describe("blockers survive re-runs", () => {
  test("a failed verify pass keeps the reviewed hash, so the next run still verifies", () => {
    const prev: ReviewState = { ...createInitialState("low"), findings: [finding], coverage: { "docs/a.md": "h1" } };
    const failed = evaluateReview(packet(), [result({ status: "failed", aiRisk: undefined })], prev, fresh, []);
    expect(failed.nextState.coverage["docs/a.md"]).toBe("h1");
    expect(failed.coverageComplete).toBe(false);
  });

  test("full mode keeps a blocker the model reports as unresolved, and asks for it", () => {
    const prev: ReviewState = { ...createInitialState("low"), findings: [finding] };
    const resolutions = [{ fingerprint: finding.fingerprint, resolved: false }];
    const kept = evaluateReview(packet(), [result({ resolutions })], prev, fresh, []);
    expect(kept.outcome.autoMerge).toBe(false);
    const prior = { ...finding };
    const chunk = { ...packet().chunks[0], priorFindings: [prior] } as PreparePacket["chunks"][number];
    expect(buildChunkPrompt(chunk).user).toContain("resolutions");
  });

  test("a silent full read of the same head does not drop a blocker", () => {
    const prev: ReviewState = { ...createInitialState("low"), findings: [finding], reviewedSha: "h".repeat(40) };
    const run = evaluateReview(packet(), [result()], prev, fresh, []);
    expect(run.nextState.findings).toHaveLength(1);
    expect(run.outcome.autoMerge).toBe(false);
  });

  test("blockers beyond the persisted cap are not forgotten", () => {
    const many = Array.from({ length: 48 }, (_, i) => ({ ...finding, fingerprint: `correctness:docs/a.md:${i}` }));
    const run = evaluateReview(packet(), [result({ findings: many })], createInitialState("low"), fresh, []);
    expect(run.nextState.findings).toHaveLength(48);
  });
});

describe("model output cannot weaken a blocker", () => {
  const raw = { ...finding, fingerprint: undefined };

  test("confidence is case-insensitive", () => {
    const [kept] = sanitizeFindings([{ ...raw, confidence: " High " }]).findings;
    expect(kept?.confidence).toBe("high");
  });

  test("a free-form model fingerprint cannot merge findings of different files", () => {
    const { findings } = sanitizeFindings([
      { ...raw, fingerprint: "待機漏れ" },
      { ...raw, fingerprint: "待機漏れ", file: "docs/b.md" },
    ]);
    expect(deduplicateFindings([], findings, []).active).toHaveLength(2);
  });

  test("[wontfix] matches a backticked fingerprint and a Japanese path", () => {
    const fingerprint = "correctness:docs/日本.md:0123456789";
    for (const body of [`[wontfix] ${fingerprint}。`, `[wontfix] \`${fingerprint}\``]) {
      expect(collectDismissedFingerprints([{ body, author_association: "OWNER" }])).toEqual([fingerprint]);
    }
  });

  test.each([
    ["the repair reply drops the P0", JSON.stringify({ findings: [], perspectivesChecked: ["docs"] })],
    ["the repair reply is unusable too", "not json"],
  ])("%s: the first reply's P0 is kept", async (_name, second) => {
    const replies = [JSON.stringify({ findings: [raw] }), second];
    const [chunkResult] = await analyzePacket(packet(), {
      apiKey: "k",
      fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: replies.shift() } }] })),
    });
    expect(chunkResult?.findings.map((f) => f.severity)).toEqual(["P0"]);
  });
});

describe("deterministic guards", () => {
  test("moving a workflow or a test away is high risk", () => {
    for (const previousPath of [".github/workflows/pr-gates.yml", "tests/check.test.ts"]) {
      const risk = classifyPrRisk({
        author: "sakamoto66",
        files: [{ path: "docs/moved.txt", previousPath, status: "renamed", additions: 1, deletions: 1 }],
      });
      expect(risk.risk, previousPath).toBe("high");
    }
  });

  test.each(["optionalDependencies", "peerDependencies", "overrides"])("a major change in %s is high risk", (key) => {
    const risk = classifyPrRisk({
      author: "app/dependabot",
      files: [{ path: "package.json", status: "modified", additions: 1, deletions: 1 }],
      packageJsonBefore: JSON.stringify({ [key]: { x: "1.0.0" } }),
      packageJsonAfter: JSON.stringify({ [key]: { x: "2.0.0" } }),
    });
    expect(risk.risk).toBe("high");
  });

  test("ai-review:paused skips the review job", () => {
    const workflow = readFileSync(".github/workflows/pr-review.yml", "utf8");
    const review = workflow.slice(workflow.indexOf("\n  review:"));
    expect(review).toContain("!contains(github.event.pull_request.labels.*.name, 'ai-review:paused')");
  });
});

describe("round 2", () => {
  const raw = { ...finding, fingerprint: finding.fingerprint };
  const replying = async (...replies: string[]) =>
    (
      await analyzePacket(packet(), {
        apiKey: "k",
        fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: replies.shift() } }] })),
      })
    )[0];

  test("two findings copying one prior fingerprint stay two", () => {
    const { findings } = sanitizeFindings([raw, { ...raw, severity: "P1", summary: "終了コードが0になる" }]);
    expect(deduplicateFindings([], findings, []).active).toHaveLength(2);
  });

  test("a repair that reports a different blocker does not replace the first one", async () => {
    const other = { ...raw, line: 9, summary: "別の問題" };
    const first = JSON.stringify({ findings: [{ ...raw, line: 1 }] });
    const chunk = await replying(first, JSON.stringify({ findings: [other], perspectivesChecked: ["docs"] }));
    expect(chunk?.findings.map((f) => f.line).sort()).toEqual([1, 9]);
  });

  test("a repair that rewords the same place or fixes the path adds no duplicate", async () => {
    const perspectivesChecked = ["docs"];
    for (const [before, after] of [
      [
        { ...raw, line: 1 },
        { ...raw, line: 1, summary: "言い換えた指摘" },
      ],
      [{ ...raw, file: "unknown" }, raw],
    ]) {
      const chunk = await replying(
        JSON.stringify({ findings: [before] }),
        JSON.stringify({ findings: [after], perspectivesChecked }),
      );
      expect(chunk?.findings).toHaveLength(1);
      expect(chunk?.status).toBe("ok");
    }
  });

  test("resolved:false of the first reply survives the repair", async () => {
    const resolution = (resolved: boolean) => [{ fingerprint: finding.fingerprint, resolved }];
    const chunk = await replying(
      JSON.stringify({ findings: [], resolutions: resolution(false) }),
      JSON.stringify({ findings: [], resolutions: resolution(true), perspectivesChecked: ["docs"] }),
    );
    expect(chunk?.resolutions.map((r) => r.resolved)).toContain(false);
  });

  test("a run where every call failed does not count as a review of that head", () => {
    const prev: ReviewState = { ...createInitialState("low"), findings: [finding], reviewedSha: "old" };
    const failed = evaluateReview(packet(), [result({ status: "failed", aiRisk: undefined })], prev, fresh, []);
    expect(failed.nextState.reviewedSha).toBe("old");
  });

  test.each(["）", "，", ")", ",", "."])("[wontfix] ignores a trailing %s", (mark) => {
    const body = `（[wontfix] ${finding.fingerprint}${mark}`;
    expect(collectDismissedFingerprints([{ body, author_association: "OWNER" }])).toEqual([finding.fingerprint]);
  });

  test("a failed enable is not saved as approved", () => {
    const run = publish({ results: [result()], failMerge: true });
    expect(run.body).toContain("| Verdict | `needs_human` |");
  });

  test("a paused PR gets no comment, label or merge call", () => {
    const run = publish({ results: [], paused: true });
    expect(run.calls).toBe("");
  });

  test("prepare stops on a paused label read at run time", () => {
    const dir = mkdtempSync(join(tmpdir(), "review-paused-"));
    const pr = { author: { login: "sakamoto66" }, headRefOid: "h", labels: [{ name: "ai-review:paused" }] };
    writeFileSync(
      join(dir, "gh"),
      `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(pr))})\n`,
    );
    chmodSync(join(dir, "gh"), 0o755);
    execFileSync(process.execPath, ["scripts/review/prepare.ts"], {
      env: { PATH: `${dir}:${process.env.PATH}`, AI_REVIEW_WORKDIR: dir, PR_NUMBER: "1", HEAD_SHA: "h" },
      stdio: "pipe",
    });
    const written = JSON.parse(readFileSync(join(dir, "prepare.json"), "utf8")) as PreparePacket;
    expect(written.paused).toBe(true);
    expect(written.chunks).toEqual([]);
  });
});

describe("round 2: rare but costly", () => {
  const blocker: ReviewFinding = { ...finding, patchHash: "h2" };

  test("an unreadable state comment is not overwritten and nothing is enabled", () => {
    const run = publish({ results: [result()], stateComment: "<!-- wiz-ai-review:comment -->\n壊れた状態" });
    expect(run.body).toBe("");
    expect(run.calls).not.toContain("--auto");
    expect(run.calls).toContain("needs-human-review");
    expect(run.failed).toBe(true);
  });

  test("a silent full read of an unchanged patch keeps the blocker on a new head", () => {
    const prev: ReviewState = { ...createInitialState("low"), findings: [blocker], reviewedSha: "old" };
    expect(evaluateReview(packet(), [result()], prev, fresh, []).nextState.findings).toHaveLength(1);
    const changedPatch = packet({ files: [changed("h3")] });
    expect(evaluateReview(changedPatch, [result()], prev, fresh, []).nextState.findings).toHaveLength(0);
  });

  test("a reported blocker records the patch it was seen on", () => {
    const run = evaluateReview(packet(), [result({ findings: [finding] })], createInitialState("low"), fresh, []);
    expect(run.nextState.findings[0]?.patchHash).toBe("h2");
  });

  test("a legacy blocker needs an explicit resolution", () => {
    const prev: ReviewState = { ...createInitialState("low"), findings: [finding], stage1ReviewedSha: "old" };
    expect(evaluateReview(packet(), [result()], prev, fresh, []).outcome.autoMerge).toBe(false);
    const resolutions = [{ fingerprint: finding.fingerprint, resolved: true }];
    expect(evaluateReview(packet(), [result({ resolutions })], prev, fresh, []).nextState.findings).toHaveLength(0);
  });

  test("an unreadable first-reply blocker is not replaced by another one", async () => {
    const replies = [
      JSON.stringify({ findings: [{ severity: "P0", file: "docs/a.md", summary: "認証が外れる" }] }),
      JSON.stringify({ findings: [finding], perspectivesChecked: ["docs"] }),
    ];
    const [chunk] = await analyzePacket(packet(), {
      apiKey: "k",
      fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: replies.shift() } }] })),
    });
    expect(chunk?.status).toBe("invalid");
    expect(chunk?.droppedBlockers).toBe(1);
  });

  test("shrinking a huge state keeps high AI risk and dropped-blocker records", () => {
    const paths = Array.from({ length: 900 }, (_, i) => `docs/長い名前のディレクトリ/file_${i}.md`);
    const state: ReviewState = {
      ...createInitialState("low"),
      coverage: Object.fromEntries(paths.map((p) => [p, "0123456789abcdef"])),
      aiRiskByFile: Object.fromEntries(paths.map((p, i) => [p, i === 899 ? "high" : "low"])),
      droppedBlockersByFile: { [paths[898] as string]: { patchHash: "h", count: 1 } },
    };
    const body = renderReviewComment({ state, deterministicReasons: [], perspectives: [] });
    const parsed = parseStateFromComment(body);
    expect(body.length).toBeLessThanOrEqual(65_536);
    expect(parsed?.aiRiskByFile[paths[899] as string]).toBe("high");
    expect(parsed?.droppedBlockersByFile[paths[898] as string]?.count).toBe(1);
  });

  test("a base change revokes the approval in the label-guard job", () => {
    const workflow = readFileSync(".github/workflows/pr-review.yml", "utf8");
    expect(workflow).toContain("github.event.action == 'edited' && github.event.changes.base != null");
    expect(workflow).toContain("github.event.action != 'edited'");
  });
});

describe("round 2: verifier cases", () => {
  test("the same summary on another file of the chunk does not stand in for a blocker", async () => {
    const two = packet({
      chunks: [{ ...packet().chunks[0], files: ["docs/a.md", "docs/b.md"] } as PreparePacket["chunks"][number]],
    });
    const replies = [
      JSON.stringify({ findings: [finding] }),
      JSON.stringify({ findings: [{ ...finding, file: "docs/b.md" }], perspectivesChecked: ["docs"] }),
    ];
    const [chunk] = await analyzePacket(two, {
      apiKey: "k",
      fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: replies.shift() } }] })),
    });
    expect(chunk?.findings.map((f) => f.file).sort()).toEqual(["docs/a.md", "docs/b.md"]);
  });

  test("a failed enable also revokes an earlier auto-merge of the bot", () => {
    const run = publish({ results: [result()], failMerge: true, labels: ["ai-review:approved"] });
    expect(run.calls).toContain("pr merge 1 --disable-auto");
  });
});

describe("round 3", () => {
  const marker = "<!-- wiz-ai-review:comment -->";
  const comment = (id: number, login: string, author_association: string) => ({
    id,
    body: marker,
    user: { login },
    author_association,
  });

  test("the legacy reviewer reads the bot's comment first, then a maintainer's, never a stranger's", () => {
    const stranger = comment(1, "someone", "NONE");
    const owner = comment(2, "owner", "OWNER");
    const bot = comment(3, "github-actions[bot]", "CONTRIBUTOR");
    expect(findLegacyStateComment([stranger, owner, bot])?.id).toBe(3);
    expect(findLegacyStateComment([stranger, owner])?.id).toBe(2);
    expect(findLegacyStateComment([stranger, comment(4, "helper", "COLLABORATOR"), owner])?.id).toBe(2);
    expect(findLegacyStateComment([stranger])).toBeNull();
  });

  const armed = (verdict: ReviewState["verdict"]) =>
    renderReviewComment({
      state: { ...createInitialState("low"), verdict, autoMergeArmed: true },
      deterministicReasons: [],
      perspectives: [],
    });

  test("a disable that failed before is retried even without the approved label or verdict", () => {
    const run = publish({ results: [result({ findings: [finding] })], stateComment: armed("needs_human") });
    expect(run.calls).toContain("pr merge 1 --disable-auto");
    expect(run.body).toContain('"autoMergeArmed":false');
  });

  test("while the disable keeps failing the marker stays in the saved state", () => {
    const run = publish({
      results: [result({ findings: [finding] })],
      stateComment: armed("approved"),
      failDisable: true,
    });
    expect(run.failed).toBe(true);
    expect(run.calls).toContain("pr ready 1 --undo");
    expect(run.body).toContain('"autoMergeArmed":true');
  });

  test("a guard label after enable: the disable is retried and the PR handed to a person", () => {
    const run = publish({ results: [result()], guardOnEnable: true, failDisable: true });
    expect(run.calls.match(/--disable-auto/g)).toHaveLength(2);
    expect(run.calls).toContain("--add-label needs-human-review");
    expect(run.body).toContain('"autoMergeArmed":true');
  });

  test("an unreadable state: a failing disable is retried and reported", () => {
    const run = publish({
      results: [result()],
      stateComment: `${marker}\n壊れた状態`,
      labels: ["ai-review:approved"],
      failDisable: true,
    });
    expect(run.calls.match(/--disable-auto/g)).toHaveLength(2);
    expect(run.calls).toContain("--add-label needs-human-review");
    expect(run.body).toBe("");
  });

  test("a failing disable after a late guard label is not saved as approved", () => {
    const run = publish({ results: [result()], guardOnEnable: true, failDisable: true });
    expect(run.body).toContain("| Verdict | `needs_human` |");
  });

  test("an unreadable state turns auto-merge off even without the approved label", () => {
    const run = publish({ results: [result()], stateComment: `${marker}\n壊れた状態` });
    expect(run.calls).toContain("pr merge 1 --disable-auto");
  });

  test("the legacy Stage 1 posts its own comment instead of editing the owner's", () => {
    const dir = mkdtempSync(join(tmpdir(), "review-stage1-"));
    const pr = {
      number: 1,
      author: { login: "sakamoto66" },
      headRefOid: "h",
      baseRefName: "main",
      isDraft: false,
      labels: [],
    };
    const state = renderReviewComment({ state: createInitialState("low"), deterministicReasons: [], perspectives: [] });
    const comments = [{ id: 10, body: state, user: { login: "sakamoto66" }, author_association: "OWNER" }];
    writeFileSync(join(dir, "pr.json"), JSON.stringify(pr));
    writeFileSync(join(dir, "comments.json"), JSON.stringify(comments));
    writeFileSync(
      join(dir, "gh"),
      `#!/usr/bin/env node
const fs=require("fs"),a=process.argv.slice(2),d=${JSON.stringify(dir)};
if(a[0]==="pr"&&a[1]==="view"){ if(a.includes("--jq")) console.log("false"); else process.stdout.write(fs.readFileSync(d+"/pr.json","utf8")); }
else if(a[0]==="api"&&a.includes("-X")) fs.appendFileSync(d+"/calls.log",a[2]+" "+a[3]+"\\n");
else if(a[0]==="api") process.stdout.write(fs.readFileSync(d+"/comments.json","utf8"));
`,
    );
    writeFileSync(join(dir, "git"), "#!/usr/bin/env node\n");
    for (const tool of ["gh", "git"]) chmodSync(join(dir, tool), 0o755);
    const output = join(dir, "agent.json");
    writeFileSync(output, JSON.stringify({ items: [{ type: "submit_review", ai_risk: "low", findings: "[]" }] }));
    execFileSync(process.execPath, ["scripts/review/stage1.ts", "publish"], {
      env: { PATH: `${dir}:${process.env.PATH}`, PR_NUMBER: "1", HEAD_SHA: "h", GH_AW_AGENT_OUTPUT: output },
      stdio: "pipe",
    });
    expect(readFileSync(join(dir, "calls.log"), "utf8")).toContain(
      "POST repos/sakamoto66/wiz-browser/issues/1/comments",
    );
  });
});

describe("owner decisions on R6, R9, R12", () => {
  test("R12: only OWNER/MEMBER comments can dismiss a finding", () => {
    const body = `[wontfix] ${finding.fingerprint}`;
    expect(collectDismissedFingerprints([{ body, author_association: "OWNER" }])).toEqual([finding.fingerprint]);
    expect(collectDismissedFingerprints([{ body, author_association: "MEMBER" }])).toEqual([finding.fingerprint]);
    expect(collectDismissedFingerprints([{ body, author_association: "COLLABORATOR" }])).toEqual([]);
  });

  test("R6: a non-Dependabot lockfile change goes to a human even when the rest is covered", () => {
    const evaluation = evaluateReview(
      packet({ lockfileChanged: true }),
      [result()],
      createInitialState("low"),
      fresh,
      [],
    );
    expect(evaluation.coverageComplete).toBe(false);
    expect(evaluation.outcome.autoMerge).toBe(false);
  });

  test("R9: findings beyond the persisted cap are kept as a count only and block auto-merge", () => {
    const many: ReviewFinding[] = Array.from({ length: 300 }, (_, i) => ({
      ...finding,
      fingerprint: `correctness:docs/a.md:h${i}`,
      summary: "あ".repeat(500),
      failureScenario: "い".repeat(800),
    }));
    const evaluation = evaluateReview(packet(), [result({ findings: many })], createInitialState("low"), fresh, []);
    expect(evaluation.nextState.findings).toHaveLength(120);
    expect(evaluation.nextState.overflowFindingCount).toBe(180);
    expect(evaluation.outcome.autoMerge).toBe(false);

    const body = renderReviewComment({
      state: evaluation.nextState,
      deterministicReasons: ["docs"],
      perspectives: ["docs"],
    });
    expect(body.length).toBeLessThanOrEqual(65_536);
    expect(parseStateFromComment(body)?.overflowFindingCount).toBe(180);
  });
});
