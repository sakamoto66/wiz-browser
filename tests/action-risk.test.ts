/** Unit tests for Pillar 1: Action Risk Tiers and single-shot Jev Commit Gate. */

import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { classifyActionRisk } from "../src/agent/action-risk.ts";
import { decideWithArbiter } from "../src/agent/arbiter.ts";
import { buildAllUsableCandidates } from "../src/agent/facts/candidates.ts";
import { type Actor, ESCALATE, GOAL_REPORTED, runAgent } from "../src/agent/index.ts";
import { AgentState } from "../src/agent/state.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Action, Page, PerceptionRequest, PerceptionResult, Policy } from "../src/core/types.ts";
import { readEvents, tmpPath } from "./helpers.ts";

const baseFacts = {
  activeDialog: false,
  signInGate: false,
  unseenCanvases: 0,
  unseenFrames: 0,
  tabsCount: 1,
  offscreenBelowPx: 0,
  disabledSubmitWithScroll: false,
  scrollRegions: [],
  unsubmittedSearch: false,
  revertedOnBlurFields: [],
};

describe("classifyActionRisk", () => {
  test("separates Tier 0 (read/nav), Tier 1 (local input), and Tier 2 (commits)", () => {
    // Tier 0
    expect(classifyActionRisk({ kind: "scroll", label: "Scroll down" })).toBe(0);
    expect(classifyActionRisk({ kind: "hover", label: "Menu" })).toBe(0);
    expect(classifyActionRisk({ kind: "click", role: "link", label: "42 comments" })).toBe(0);
    expect(classifyActionRisk({ kind: "click", role: "link", label: "Submit" })).toBe(0);
    expect(classifyActionRisk({ kind: "click", role: "button", label: "Apply Filters" })).toBe(0);
    expect(classifyActionRisk({ kind: "click", role: "button", label: "Next Page" })).toBe(0);

    // Tier 1
    expect(classifyActionRisk({ kind: "fill", role: "textbox", label: "Body" })).toBe(1);
    expect(classifyActionRisk({ kind: "select", role: "combobox", label: "Color → Blue" })).toBe(1);
    expect(classifyActionRisk({ kind: "upload", label: "Resume" })).toBe(1);
    expect(classifyActionRisk({ kind: "click", role: "checkbox", label: "Agree" })).toBe(1);

    // Tier 2
    expect(classifyActionRisk({ kind: "click", role: "button", label: "Go", change: "form" })).toBe(2);
    expect(classifyActionRisk({ kind: "click", role: "button", label: "Upvote" })).toBe(2);
    expect(classifyActionRisk({ kind: "click", role: "button", label: "Downvote" })).toBe(2);
    expect(classifyActionRisk({ kind: "click", role: "button", label: "Create submission" })).toBe(2);
    expect(classifyActionRisk({ kind: "click", role: "button", label: "Save" })).toBe(2);
    expect(classifyActionRisk({ kind: "click", role: "button", label: "Invite" })).toBe(2);
    expect(classifyActionRisk({ kind: "click", role: "link", label: "Delete" })).toBe(2);
    expect(classifyActionRisk({ kind: "click", role: "link", label: "Add to Cart" })).toBe(2);
  });
});

describe("decideWithArbiter risk tiers & commit gate flags", () => {
  test("rejects low-confidence hover and skips low-confidence commit in favor of viable nav", () => {
    const hoverOnly = buildAllUsableCandidates([{ id: "h", kind: "hover", label: "Products" }], "Find item");
    const hoverDec = decideWithArbiter(
      {
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map([[hoverOnly[0].key, 0.52]]),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.13,
      },
      baseFacts,
      hoverOnly,
      new AgentState(),
      { goal: "Find item", values: [] },
    );
    expect(hoverDec.kind).toBe("stuck");

    const actions: Action[] = [
      { id: "up", kind: "click", role: "button", label: "Upvote", change: "form" },
      { id: "nav", kind: "click", role: "link", label: "12 comments" },
    ];
    const cands = buildAllUsableCandidates(actions, "Reply to admin");
    const keyOf = (id: string) => cands.find((c) => c.raw.id === id)?.key ?? "";
    const dec = decideWithArbiter(
      {
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map([
          [keyOf("up"), 1.2], // below Tier 2 floor (1.5)
          [keyOf("nav"), 1.1], // above Tier 0 floor (1.0)
        ]),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.3,
      },
      baseFacts,
      cands,
      new AgentState(),
      { goal: "Reply to admin", values: [] },
    );
    expect(dec.kind).toBe("act");
    expect(dec.candidate?.raw.id).toBe("nav");
    expect(dec.needsCommitCheck).toBeUndefined();
  });

  test("marks borderline or contested Tier 2 commits with needsCommitCheck, skips on confident uncontested commit", () => {
    const actions: Action[] = [
      { id: "up", kind: "click", role: "button", label: "Upvote" },
      { id: "down", kind: "click", role: "button", label: "Downvote" },
    ];
    const cands = buildAllUsableCandidates(actions, "Dislike the post");
    const keyOf = (id: string) => cands.find((c) => c.raw.id === id)?.key ?? "";

    // Borderline score (2.0 < 2.5) -> needsCommitCheck
    const borderline = decideWithArbiter(
      {
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map([
          [keyOf("down"), 2.0],
          [keyOf("up"), 0.5],
        ]),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.5,
      },
      baseFacts,
      cands,
      new AgentState(),
      { goal: "Dislike the post", values: [] },
    );
    expect(borderline.kind).toBe("act");
    expect(borderline.needsCommitCheck).toBe(true);

    // Contested high score (3.0 vs 2.8) -> needsCommitCheck with competingCommits
    const contested = decideWithArbiter(
      {
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map([
          [keyOf("up"), 3.0],
          [keyOf("down"), 2.8],
        ]),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.75,
      },
      baseFacts,
      cands,
      new AgentState(),
      { goal: "Dislike the post", values: [] },
    );
    expect(contested.kind).toBe("act");
    expect(contested.needsCommitCheck).toBe(true);
    expect(contested.competingCommits).toEqual(["Downvote"]);

    // Confident uncontested (3.5 vs 0.5) -> direct execution without commit_check
    const clear = decideWithArbiter(
      {
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map([
          [keyOf("down"), 3.5],
          [keyOf("up"), 0.5],
        ]),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      },
      baseFacts,
      cands,
      new AgentState(),
      { goal: "Dislike the post", values: [] },
    );
    expect(clear.kind).toBe("act");
    expect(clear.needsCommitCheck).toBeUndefined();
  });
});

describe("runAgent Commit Gate (案2: single-shot Jev commit_check)", () => {
  test("holds an uncertain mutation and escalates when commit_check is below threshold", async () => {
    const clicked: string[] = [];
    const page: Page = {
      url: "https://forum.test/f/news",
      title: "News",
      text: "Post #1",
      actions: [{ id: "up", kind: "click", node: 1, role: "button", label: "Upvote", change: "form" }],
    };
    const browser: Actor = {
      observe: async () => page,
      fresh: async () => true,
      act: async (a) => {
        clicked.push(String(a.label));
      },
    };
    const purposes: string[] = [];
    const policy: Policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async (req: PerceptionRequest): Promise<PerceptionResult> => ({
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map(req.candidates.map((c) => [c.key, 1.9])),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.47,
      }),
      scoreNoul: async (_state, _items, purpose) => {
        purposes.push(purpose ?? "");
        return new Map([["commit_ok", 0.3]]);
      },
    };

    const log = join(tmpPath(), "commit-hold.jsonl");
    const recorder = new Recorder(log);
    const res = await runAgent(browser, policy, { goal: "Dislike the first post", values: [] }, recorder);
    recorder.close();

    expect(res.outcome).toBe(ESCALATE);
    expect(res.detail).toContain('Held uncertain mutating action "Upvote"');
    expect(clicked).toEqual([]);
    expect(purposes).toContain("commit_check");
    expect(readEvents(log).some((e) => e.type === "commit_gate" && e.approved === false)).toBe(true);
  });

  test("executes a borderline mutation when commit_check confirms it", async () => {
    let voted = false;
    const browser: Actor = {
      observe: async () => ({
        url: "https://forum.test/f/news",
        title: "News",
        text: voted ? "Downvoted" : "Post #1",
        marker: [voted],
        actions: [{ id: "down", kind: "click", node: 1, role: "button", label: "Downvote", change: "form" }],
      }),
      fresh: async () => true,
      act: async () => {
        voted = true;
      },
    };
    const policy: Policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async (req: PerceptionRequest): Promise<PerceptionResult> => ({
        goalDone: voted ? 0.95 : 0,
        hasBlocker: 0,
        scores: new Map(req.candidates.map((c) => [c.key, 2.0])),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.5,
      }),
      scoreNoul: async () => new Map([["commit_ok", 0.92]]),
    };

    const log = join(tmpPath(), "commit-ok.jsonl");
    const recorder = new Recorder(log);
    const res = await runAgent(browser, policy, { goal: "Dislike the first post", values: [] }, recorder);
    recorder.close();

    expect(res.outcome).toBe(GOAL_REPORTED);
    expect(voted).toBe(true);
    expect(readEvents(log).some((e) => e.type === "commit_gate" && e.approved === true)).toBe(true);
  });
});
