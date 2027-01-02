/** Unit tests for Jev Vision (`assets`, `box`, `noul`, `choice`, `TypeSafe-Danger-Zone-Images`) and VisionFallback. */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { type Actor, Budget, READ_ONLY, runAgent } from "../src/agent/index.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Page, PerceptionRequest, Plan, Policy } from "../src/core/types.ts";
import { PolicyError } from "../src/core/types.ts";
import { type Fetch, JevPolicy } from "../src/policies/jev.ts";
import { validateBox } from "../src/policies/jev-client.ts";
import { SiteMemory } from "../src/storage/memory.ts";

function fakeFetch(responseBody: unknown): {
  fetch: Fetch;
  captured: {
    headers: Record<string, string>;
    body: Record<string, unknown>;
    multipart: boolean;
    rawText: string;
  }[];
} {
  const captured: {
    headers: Record<string, string>;
    body: Record<string, unknown>;
    multipart: boolean;
    rawText: string;
  }[] = [];
  const fetch: Fetch = async (_url, init) => {
    const multipart = Boolean(init.rawBody);
    const rawText = init.rawBody ? Buffer.from(init.rawBody).toString("latin1") : "";
    captured.push({ headers: init.headers, body: JSON.parse(init.body), multipart, rawText });
    return { status: 200, json: async () => responseBody };
  };
  return { fetch, captured };
}

test("validateBox accepts normalized 0..1 bounds and rejects malformed boxes", () => {
  expect(validateBox({ box: { top: 0.1, bottom: 0.5, left: 0.2, right: 0.8 }, confidence: 0.9 })).toEqual({
    box: { top: 0.1, bottom: 0.5, left: 0.2, right: 0.8 },
    confidence: 0.9,
  });
  expect(() => validateBox({ box: { top: 0.6, bottom: 0.5, left: 0.2, right: 0.8 }, confidence: 0.9 })).toThrow(
    PolicyError,
  );
  expect(() => validateBox({ box: { top: -0.1, bottom: 0.5, left: 0.2, right: 0.8 }, confidence: 0.9 })).toThrow(
    PolicyError,
  );
  expect(() => validateBox({ box: { top: 0.1, bottom: 0.5, left: 0.2, right: 1.2 }, confidence: 0.9 })).toThrow(
    PolicyError,
  );
  expect(() => validateBox({ box: { top: 0.1, bottom: 0.5, left: 0.2, right: 0.8 }, confidence: 2 })).toThrow(
    PolicyError,
  );
  expect(() => validateBox({})).toThrow(PolicyError);
});

test("JevPolicy.locateBox sends TypeSafe-Danger-Zone-Images header with multipart JPEG asset", async () => {
  vi.stubEnv("TYPESAFE_API_KEY", "test-key");
  const { fetch, captured } = fakeFetch({
    model: "jev-1.14.0",
    answers: {
      visible: { noul: 0.92 },
      target: { box: { top: 0.2, bottom: 0.4, left: 0.3, right: 0.5 }, confidence: 0.88 },
    },
    usage: { input_tokens: 300, output_tokens: 12 },
  });
  const policy = new JevPolicy({ fetch });
  const res = await policy.locateBox("AAAA", "Click green seat B4", { goal: "Book B4" });

  expect(captured).toHaveLength(1);
  expect(captured[0].multipart).toBe(true);
  expect(captured[0].headers["TypeSafe-Danger-Zone-Images"]).toBe("true");
  expect(captured[0].headers["Content-Type"]).toContain("multipart/form-data; boundary=");
  expect(captured[0].rawText).toContain('name="request"');
  expect(captured[0].rawText).toContain('name="viewport-jpeg"');
  expect(captured[0].body.assets).toEqual({
    "wiz-browser-viewport-img": { type: "image", part: "viewport-jpeg" },
  });
  expect(res).toEqual({
    visible: 0.92,
    box: { top: 0.2, bottom: 0.4, left: 0.3, right: 0.5 },
    confidence: 0.88,
  });
  expect(policy.calls[0].purpose).toBe("vision_box");
});

test("JevPolicy.askVisual supports both boolean noul and discrete choice questions", async () => {
  vi.stubEnv("TYPESAFE_API_KEY", "test-key");
  const noulMock = fakeFetch({
    model: "jev-1.14.0",
    answers: { answer: { noul: 0.85 } },
  });
  const p1 = new JevPolicy({ fetch: noulMock.fetch });
  const r1 = await p1.askVisual("BBBB", "Is the red error banner shown?");
  expect(r1.noul).toBe(0.85);
  expect(r1.confidence).toBe(0.85);

  const choiceMock = fakeFetch({
    model: "jev-1.14.0",
    answers: { answer: { choice: "2", probabilities: { "1": 0.1, "2": 0.9 }, confidence: 0.9 } },
  });
  const p2 = new JevPolicy({ fetch: choiceMock.fetch });
  const r2 = await p2.askVisual("BBBB", "Which badge color?", ["Green", "Red"]);
  expect(r2).toEqual({ choice: "Red", confidence: 0.9 });
});

test("JevPolicy.verifyVisualClaims maps noul scores to MET / NOT_MET / UNKNOWN", async () => {
  vi.stubEnv("TYPESAFE_API_KEY", "test-key");
  const { fetch } = fakeFetch({
    model: "jev-1.14.0",
    answers: {
      v_0: { noul: 0.91 },
      v_1: { noul: 0.12 },
      v_2: { noul: 0.52 },
    },
  });
  const policy = new JevPolicy({ fetch });
  const map = await policy.verifyVisualClaims("CCCC", ["Green check", "Error banner", "Tiny icon"]);
  expect(map.get("Green check")?.verdict).toBe("MET");
  expect(map.get("Error banner")?.verdict).toBe("NOT_MET");
  expect(map.get("Tiny icon")?.verdict).toBe("UNKNOWN");
});

test("runAgent triggers VisionFallback on unseen canvas with low DOM confidence, clicks box center, and records visual landmark", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wiz-browser-vision-"));
  const recorder = new Recorder(join(dir, "run.jsonl"));
  const memory = new SiteMemory(join(dir, "mem"));
  let clicked: Record<string, unknown> | null = null;
  let stateText = "Seat map (canvas)";
  let done = false;

  const browser: Actor = {
    observe: async () =>
      ({
        url: "https://seats.test/map/42",
        title: "Seats",
        text: stateText,
        marker: [stateText],
        w: 1000,
        h: 500,
        status: { kind: "ready", unseen: { canvases: done ? 0 : 1, frames: 0, objects: 0 } },
        actions: [],
      }) as Page,
    fresh: async () => true,
    act: async (action) => {
      clicked = action;
      stateText = "Seat B4 selected";
      done = true;
    },
    screenshotJpeg: async () => "FAKE_JPEG",
    inspectPoint: async () => ({ tag: "canvas", role: "", label: "Seat B4", change: null }),
  };

  let calls = 0;
  const policy: Policy = {
    name: "stub",
    calls: [],
    config: () => ({ chooser: "stub" }),
    perceive: async (req: PerceptionRequest) => {
      calls++;
      return {
        goalDone: calls === 1 ? 0 : 0.95,
        hasBlocker: 0,
        scores: new Map(req.candidates.map((c) => [c.key, 0])),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      };
    },
    locateBox: async () => ({
      visible: 0.95,
      box: { top: 0.2, bottom: 0.4, left: 0.4, right: 0.6 },
      confidence: 0.9,
    }),
    // A Jev stand-in can be asked commit_check (press-safety: without it the press is refused).
    scoreNoul: async (_state, items) => new Map(items.map((i) => [i.key, i.key === "commit_ok" ? 0.95 : 0])),
  };

  const plan: Plan = { goal: "Select seat B4", values: [] };
  const result = await runAgent(browser, policy, plan, recorder, new Budget(), { memory });
  recorder.close();

  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(clicked).toMatchObject({ kind: "click_box", x: 500, y: 150 });
  expect(memory.landmarks("https://seats.test/map/99")).toHaveLength(1);
});

test("a vision click on an unnamed canvas is confirmed with the locate instruction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wiz-browser-vision-"));
  const recorder = new Recorder(join(dir, "run.jsonl"));
  const memory = new SiteMemory(join(dir, "mem"));
  let clicked: Record<string, unknown> | null = null;
  let stateText = "Seat map (canvas)";
  let done = false;

  const browser: Actor = {
    observe: async () =>
      ({
        url: "https://seats.test/map/42",
        title: "Seats",
        text: stateText,
        marker: [stateText],
        w: 1000,
        h: 500,
        status: { kind: "ready", unseen: { canvases: done ? 0 : 1, frames: 0, objects: 0 } },
        actions: [],
      }) as Page,
    fresh: async () => true,
    act: async (action) => {
      clicked = action;
      stateText = "Seat B4 selected";
      done = true;
    },
    screenshotJpeg: async () => "FAKE_JPEG",
    inspectPoint: async () => ({ tag: "canvas", role: "", label: "", change: null }),
  };

  const asked: Record<string, unknown>[] = [];
  let calls = 0;
  const policy: Policy = {
    name: "stub",
    calls: [],
    config: () => ({ chooser: "stub" }),
    perceive: async (req: PerceptionRequest) => {
      calls++;
      return {
        goalDone: calls === 1 ? 0 : 0.95,
        hasBlocker: 0,
        scores: new Map(req.candidates.map((c) => [c.key, 0])),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      };
    },
    locateBox: async () => ({
      visible: 0.95,
      box: { top: 0.2, bottom: 0.4, left: 0.4, right: 0.6 },
      confidence: 0.9,
    }),
    // A Jev stand-in can be asked commit_check (press-safety: without it the press is refused).
    scoreNoul: async (state, items) => {
      asked.push(state);
      return new Map(items.map((i) => [i.key, i.key === "commit_ok" ? 0.95 : 0]));
    },
  };

  const plan: Plan = { goal: "Select seat B4", values: [] };
  const result = await runAgent(browser, policy, plan, recorder, new Budget(), { memory });
  recorder.close();

  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(clicked).toMatchObject({ kind: "click_box", x: 500, y: 150 });
  const checks = asked.filter((state) => "proposed_action" in state);
  expect(checks).toHaveLength(1);
  expect(checks[0].vision_target).toMatchObject({
    element: "canvas",
    asked_for: expect.stringContaining("Select seat B4"),
  });
});

test("VisionFallback enforces read-only refusal when inspectPoint finds a mutating form button", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wiz-browser-vision-ro-"));
  const recorder = new Recorder(join(dir, "run.jsonl"));
  const browser: Actor = {
    observe: async () => ({
      url: "https://shop.test/pay",
      title: "Pay",
      text: "Pay",
      w: 1000,
      h: 500,
      status: { kind: "ready", unseen: { canvases: 1, frames: 0, objects: 0 } },
      actions: [],
    }),
    fresh: async () => true,
    act: async () => {
      throw new Error("must not act in read-only");
    },
    screenshotJpeg: async () => "FAKE_JPEG",
    inspectPoint: async () => ({ tag: "button", role: "button", label: "Buy Now", change: "form" }),
  };
  const policy: Policy = {
    name: "stub",
    calls: [],
    config: () => ({ chooser: "stub" }),
    perceive: async (req: PerceptionRequest) => ({
      goalDone: 0,
      hasBlocker: 0,
      scores: new Map(req.candidates.map((c) => [c.key, 0])),
      destructive: new Map(),
      fillValue: null,
      confidence: 0.9,
    }),
    locateBox: async () => ({
      visible: 0.95,
      box: { top: 0.5, bottom: 0.6, left: 0.5, right: 0.6 },
      confidence: 0.9,
    }),
  };

  const plan: Plan = { goal: "Inspect pay page", values: [] };
  const result = await runAgent(browser, policy, plan, recorder, new Budget(), { readOnly: { allow: [] } });
  recorder.close();
  expect(result.outcome).toBe(READ_ONLY);
  expect(result.detail).toContain("Buy Now");
});

test("JevPolicy.selectBlocks parses structured Jev answers", async () => {
  vi.stubEnv("TYPESAFE_API_KEY", "test-key");
  const page: Page = { url: "https://shop.test/", title: "Shop", text: "Order confirmed #42", actions: [] };
  const plan: Plan = { goal: "Confirm order", values: [] };

  const pBlocks = new JevPolicy({
    fetch: fakeFetch({
      model: "jev-latest",
      answers: {
        block_b1: { choice: "MATCH", probabilities: { MATCH: 0.9, NO: 0.1 }, confidence: 0.9 },
        block_b2: { choice: "NO", probabilities: { MATCH: 0.1, NO: 0.9 }, confidence: 0.9 },
      },
    }).fetch,
  });
  const selected = await pBlocks.selectBlocks(page, plan, "order number", [
    { key: "b1", text: "Order confirmed #42" },
    { key: "b2", text: "Footer links" },
  ]);
  expect([...selected]).toEqual(["b1"]);
});
