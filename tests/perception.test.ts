/** Unit tests for Layer 2 Jev perception (`perception.ts`, `validateScore`, `scoreZones`, `fitPerception`, `ScriptedPolicy`). */

import { describe, expect, test, vi } from "vitest";
import { buildAllUsableCandidates, selectBalancedCandidates } from "../src/agent/facts/candidates.ts";
import { extractDomFacts } from "../src/agent/facts/dom-facts.ts";
import { AgentState } from "../src/agent/state.ts";
import { type Action, type Page, type PerceptionRequest, PolicyError } from "../src/core/types.ts";
import { type Fetch, JevPolicy } from "../src/policies/jev.ts";
import { validateScore } from "../src/policies/jev-client.ts";
import { fitPerception } from "../src/policies/jev-fit.ts";
import {
  buildPerceptionRequest,
  buildZoneQuestions,
  DEFAULT_SCORE_CRITERIA,
  parsePerceptionResult,
  parseZoneScores,
  ZONE_SCORE_CRITERIA,
} from "../src/policies/perception.ts";
import { ScriptedPolicy } from "../src/policies/scripted.ts";

describe("validateScore", () => {
  test("accepts valid score with confidence, probabilities fallback, or score/maxScore fallback", () => {
    expect(validateScore({ score: 4, confidence: 0.92 }, 4)).toEqual({ score: 4, confidence: 0.92 });
    expect(validateScore({ score: 2, probabilities: { "0": 0.1, "2": 0.7, "4": 0.2 } }, 4)).toEqual({
      score: 2,
      confidence: 0.7,
    });
    expect(validateScore({ score: 3 }, 4)).toEqual({ score: 3, confidence: 0.75 });
    expect(validateScore({ score: 0 }, 0)).toEqual({ score: 0, confidence: 0 });
  });

  test("rejects non-objects, out-of-range scores, and malformed confidence/probabilities", () => {
    for (const bad of [
      null,
      [],
      "4",
      {},
      { score: -1 },
      { score: 5 },
      { score: Number.NaN },
      { score: 2, confidence: 1.5 },
      { score: 2, probabilities: [] },
      { score: 2, probabilities: {} },
      { score: 2, probabilities: { "2": -0.1 } },
    ]) {
      expect(() => validateScore(bad, 4)).toThrow(PolicyError);
    }
  });
});

describe("perception request & response builders", () => {
  test("buildPerceptionRequest includes goal_done, has_blocker, sc_*, conditional dest_*, fill_value, upload_file, and serviceFacts", async () => {
    const actions: Action[] = [
      { id: "f1", kind: "fill", node: 1, role: "textbox", label: "Name", value: "" },
      { id: "u1", kind: "upload", node: 2, role: "button", label: "Resume" },
      { id: "b1", kind: "click", node: 3, role: "button", label: "Submit Order" },
      { id: "b2", kind: "click", node: 4, role: "button", label: "Delete Account" },
      { id: "b3", kind: "click", node: 5, role: "link", label: "Details" },
    ];
    const page: Page = {
      url: "https://shop.test/form",
      title: "Form",
      text: "Body",
      read: { text: "Full read", chars: [9, 9] },
      offscreen_tables: { text: "Table", chars: [5, 5] },
      regions: [{ key: "main", actions: 5 }],
      actions,
    };
    const candidates = buildAllUsableCandidates(actions, "Fill form");
    const facts = await extractDomFacts({
      page,
      goal: "Fill form",
      candidates,
      state: new AgentState(),
      serviceFacts: ["Use DD/MM/YYYY"],
    });
    const req: PerceptionRequest = {
      goal: "Fill form without submitting",
      page,
      facts,
      candidates,
      history: [{ step: 1, action: "Open" }],
      values: [{ label: "Name", value: "Alice" }],
      files: [{ label: "CV", value: "/tmp/cv.pdf" }],
      goalAllowsDestructive: false,
      doNotSubmit: true,
      notes: ["Note 1"],
      instructions: ["Instr 1"],
    };

    const done = (walled: string[]) =>
      JSON.stringify(
        buildPerceptionRequest("jev-1.16.0", { ...req, facts: { ...facts, signInBlockedUrls: walled } }).questions
          .goal_done,
      );
    expect(done([])).not.toContain("behind the sign-in");
    expect(done(["https://shop.test/login"])).toContain("behind the sign-in");

    const built = buildPerceptionRequest("jev-1.16.0", req);
    expect(DEFAULT_SCORE_CRITERIA).toHaveLength(5);
    expect(ZONE_SCORE_CRITERIA).toHaveLength(5);
    expect(built.state.service_facts).toEqual(["Use DD/MM/YYYY"]);
    expect(built.state.notes_from_earlier_attempts).toEqual(["Note 1"]);
    expect(built.state.host_agent_instructions).toEqual(["Instr 1"]);
    expect(built.questions).toHaveProperty("goal_done");
    expect(built.questions).toHaveProperty("has_blocker");
    expect(built.questions).toHaveProperty("fill_value");
    expect(built.questions).toHaveProperty("upload_file");
    // Submit Order (doNotSubmit) and Delete Account (destructive) get dest_ questions; Details does not.
    const submitKey = candidates.find((c) => c.raw.id === "b1")?.key ?? "";
    const deleteKey = candidates.find((c) => c.raw.id === "b2")?.key ?? "";
    const detailsKey = candidates.find((c) => c.raw.id === "b3")?.key ?? "";
    expect(built.destructiveKeys).toEqual([submitKey, deleteKey]);
    expect(built.questions).toHaveProperty(`dest_${submitKey}`);
    expect(built.questions).toHaveProperty(`dest_${deleteKey}`);
    expect(built.questions).not.toHaveProperty(`dest_${detailsKey}`);

    const parsed = parsePerceptionResult(
      {
        goal_done: { noul: 0.1 },
        has_blocker: { noul: 0.05 },
        ...Object.fromEntries(
          candidates.map((c, idx) => [`sc_${c.key}`, { score: idx === 0 ? 4 : 1, confidence: 0.9 }]),
        ),
        [`dest_${submitKey}`]: { noul: 0.85 },
        [`dest_${deleteKey}`]: { noul: 0.95 },
        fill_value: { choice: "1", confidence: 0.8, probabilities: { "1": 0.9, NONE: 0.1 } },
        upload_file: { choice: "1", confidence: 0.85, probabilities: { "1": 0.9, NONE: 0.1 } },
      },
      built,
    );
    expect(parsed.goalDone).toBe(0.1);
    expect(parsed.hasBlocker).toBe(0.05);
    expect(parsed.scores.get(candidates[0].key)).toBe(4);
    expect(parsed.destructive.get(deleteKey)).toBe(0.95);
    expect(parsed.fillValue).toBe("Alice");
    expect(parsed.uploadFile).toBe("/tmp/cv.pdf");
    expect(parsed.confidence).toBe(0.8);
  });

  test("zone routing builds z_<ZONE> score questions and parses zone scores", async () => {
    vi.stubEnv("TYPESAFE_API_KEY", "test");
    const summaries = { HEADER_SEARCH: "2 controls", TOOLBAR_SORT: "1 controls" };
    const built = buildZoneQuestions("Sort ascending", { url: "https://shop.test", title: "Shop" }, summaries, {
      diagnosis: "wrong zone",
      next_strategy: "use sort",
      recommended_zone: "TOOLBAR_SORT",
      already_has_answer: false,
    });
    expect(built.zones).toEqual(["HEADER_SEARCH", "TOOLBAR_SORT"]);
    expect(built.questions).toHaveProperty("z_HEADER_SEARCH");
    expect(built.questions).toHaveProperty("z_TOOLBAR_SORT");
    expect(built.state.strategic_replan).toBeDefined();

    const parsed = parseZoneScores(
      { z_HEADER_SEARCH: { score: 1 }, z_TOOLBAR_SORT: { score: 4, confidence: 0.9 } },
      summaries,
    );
    expect(parsed).toEqual({ HEADER_SEARCH: 1, TOOLBAR_SORT: 4 });

    const fetch: Fetch = async () => ({
      status: 200,
      json: async () => ({
        model: "jev-1.16.0",
        answers: { z_HEADER_SEARCH: { score: 1 }, z_TOOLBAR_SORT: { score: 4 } },
        usage: { input_tokens: 30, output_tokens: 4 },
      }),
    });
    const policy = new JevPolicy({ fetch });
    expect(await policy.scoreZones("Sort", { url: "https://shop.test", title: "Shop" }, summaries)).toEqual({
      HEADER_SEARCH: 1,
      TOOLBAR_SORT: 4,
    });
    expect(await policy.scoreZones("Sort", { url: "https://shop.test", title: "Shop" }, {})).toEqual({});
    expect(policy.calls[0].purpose).toBe("score_zones");
  });

  test("fitPerception trims values/candidates/text to fit strict token and criteria budgets", async () => {
    const actions: Action[] = Array.from({ length: 40 }, (_, i) => ({
      id: `b${i}`,
      kind: "click",
      node: i + 1,
      role: "button",
      label: `Button ${i} ${"x".repeat(40)}`,
    }));
    const page: Page = {
      url: "https://shop.test",
      title: "Big",
      text: "Word ".repeat(4000),
      read: { text: "Read ".repeat(2000), chars: [10000, 10000] },
      offscreen_tables: { text: "Row ".repeat(2000), chars: [8000, 8000] },
      actions,
    };
    const candidates = selectBalancedCandidates(
      buildAllUsableCandidates(actions, "Click Button 0"),
      "Click Button 0",
      40,
    );
    const req: PerceptionRequest = {
      goal: "Click Button 0",
      page,
      facts: await extractDomFacts({ page, goal: "Click Button 0", candidates, state: new AgentState() }),
      candidates,
      history: Array.from({ length: 10 }, (_, i) => ({ step: i, action: `a${i}` })),
      values: Array.from({ length: 300 }, (_, i) => ({ label: `L${i}`, value: `V${i}` })),
      goalAllowsDestructive: false,
    };

    const fitted = fitPerception(req, (r) => buildPerceptionRequest("jev-1", r), 4000);
    expect(fitted.dropped).toBeGreaterThan(0);
    expect(fitted.candidateKeys.length).toBeLessThan(40);
  });
});

describe("ScriptedPolicy.perceive", () => {
  test("handles NEEDS_HUMAN, BLOCKED, UPLOAD_FILE, and scroll-down fallback", async () => {
    const pageWithScroll: Page = {
      url: "https://shop.test",
      title: "Shop",
      text: "Top",
      actions: [
        { id: "u1", kind: "upload", node: 1, label: "Resume" },
        { id: "scroll_down", kind: "scroll", label: "Scroll down", delta: 500 },
      ],
    };
    const makeReq = async (page: Page): Promise<PerceptionRequest> => {
      const candidates = buildAllUsableCandidates(page.actions as Action[], "Upload");
      return {
        goal: "Upload",
        page,
        facts: await extractDomFacts({ page, goal: "Upload", candidates, state: new AgentState() }),
        candidates,
        history: [],
        values: [],
        files: [{ label: "CV", value: "/tmp/cv.txt" }],
        goalAllowsDestructive: false,
      };
    };

    const scrollPolicy = new ScriptedPolicy([{ operation: "CLICK", label: "Target Below" }]);
    const scrollRes = await scrollPolicy.perceive(await makeReq(pageWithScroll));
    const req = await makeReq(pageWithScroll);
    const sdKey = req.candidates.find((c) => c.raw.kind === "scroll")?.key ?? "";
    expect(scrollRes.scores.get(sdKey)).toBe(4);

    const uploadPolicy = new ScriptedPolicy([{ operation: "UPLOAD_FILE", label: "Resume", text: "/tmp/cv.txt" }]);
    const uploadRes = await uploadPolicy.perceive(req);
    const uKey = req.candidates.find((c) => c.raw.kind === "upload")?.key ?? "";
    expect(uploadRes.scores.get(uKey)).toBe(4);
    expect(uploadRes.uploadFile).toBe("/tmp/cv.txt");

    const humanPolicy = new ScriptedPolicy([{ operation: "NEEDS_HUMAN" }]);
    expect((await humanPolicy.perceive(req)).hasBlocker).toBe(1);

    const blockedPolicy = new ScriptedPolicy([{ operation: "BLOCKED" }]);
    expect((await blockedPolicy.perceive(req)).goalDone).toBe(0);
  });
});
