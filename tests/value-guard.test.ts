/** Regression tests for P1-3 (general numeric mismatch guard + Vision click_box block) and P1-4 (silent-POST repeat-click veto). */

import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { decideWithArbiter } from "../src/agent/arbiter.ts";
import { Attempt } from "../src/agent/attempt.ts";
import { buildAllUsableCandidates } from "../src/agent/facts/candidates.ts";
import { extractDomFacts } from "../src/agent/facts/dom-facts.ts";
import { stopReason } from "../src/agent/guards.ts";
import {
  type Actor,
  ESCALATE,
  GOAL_REPORTED,
  NEEDS_HUMAN,
  NEEDS_VALUE,
  REPEATED_CLICK,
  runAgent,
  STUCK,
} from "../src/agent/index.ts";
import { AgentState } from "../src/agent/state.ts";
import {
  emptyBodyField,
  findNumericMismatch,
  findUnfilledFormField,
  isFinalizingClick,
} from "../src/agent/value-guard.ts";
import { VisionFallback } from "../src/agent/vision-fallback.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Action, Page, PerceptionResult, Plan, Policy } from "../src/core/types.ts";
import { readEvents, tmpPath } from "./helpers.ts";

describe("P1-3: general numeric mismatch guard and Vision click_box block", () => {
  test("detects numeric mismatches across non-qty fields, selects, and labeled page text", () => {
    const textPage: Page = {
      url: "https://hotel.test/book",
      text: "Guests: 1\nBudget: $500\nTemp:\n18 °C",
      actions: [],
    };
    expect(findNumericMismatch(textPage, [{ label: "Guests", value: "3" }])).toEqual({
      label: "Guests",
      shown: "1",
      wanted: "3",
      source: "text",
    });
    expect(findNumericMismatch(textPage, [{ label: "Budget", value: "$1,200" }])).toEqual({
      label: "Budget",
      shown: "$500",
      wanted: "$1,200",
      source: "text",
    });
    expect(findNumericMismatch(textPage, [{ label: "Temp", value: "22 °C" }])).toEqual({
      label: "Temp",
      shown: "18 °C",
      wanted: "22 °C",
      source: "text",
    });
    expect(findNumericMismatch(textPage, [{ label: "Guests", value: "1" }])).toBeNull();
    expect(findNumericMismatch(textPage, [{ label: "Rooms", value: "2" }])).toBeNull(); // absent label is not judged

    const fieldPage: Page = {
      url: "https://hotel.test/book",
      text: "",
      actions: [
        { id: "g", kind: "fill", label: "Guests", value: "1" },
        { id: "r", kind: "select", label: "Rooms → 3", value: "3", current_value: "1" },
      ],
    };
    expect(findNumericMismatch(fieldPage, [{ label: "Guests", value: "3" }])).toMatchObject({
      label: "Guests",
      shown: "1",
      wanted: "3",
      source: "field",
    });
    expect(findNumericMismatch(fieldPage, [{ label: "Rooms", value: "2" }])).toMatchObject({
      label: "Rooms",
      shown: "1",
      wanted: "2",
      source: "field",
    });
  });

  test("hard-blocks finalizing DOM clicks (submit/book/buy/checkout/pay/confirm/save/place order) and DONE on non-qty numeric mismatch", async () => {
    const finalizingLabels = ["Submit", "Place Order", "Confirm", "Save", "Buy", "Book", "Checkout", "Pay"];
    for (const label of finalizingLabels) {
      expect(isFinalizingClick({ kind: "click", label })).toBe(true);
      expect(isFinalizingClick({ kind: "click_box", label })).toBe(true);
    }

    const actions: Action[] = [
      { id: "plus", kind: "click", node: 1, label: "Add guest" },
      { id: "book", kind: "click", node: 2, label: "Book" },
      { id: "pay", kind: "click", node: 3, label: "Pay" },
      { id: "checkout", kind: "click", node: 4, label: "Checkout" },
    ];
    const page: Page = { url: "https://hotel.test/book", text: "Guests: 1", actions };
    const plan: Plan = { goal: "Book for 3 guests", values: [{ label: "Guests", value: "3" }] };
    const candidates = buildAllUsableCandidates(actions, plan.goal);
    const byId = (id: string) => candidates.find((c) => c.raw.id === id)?.key ?? "";
    const facts = await extractDomFacts({ page, goal: plan.goal, candidates, state: new AgentState() });

    // Even with goalDone=0.99 and top score 4.0 on Book/Pay/Checkout, DONE and finalizing clicks are hard-blocked.
    const decision = decideWithArbiter(
      {
        goalDone: 0.99,
        hasBlocker: 0,
        scores: new Map([
          [byId("book"), 4.0],
          [byId("pay"), 4.0],
          [byId("checkout"), 4.0],
          [byId("plus"), 1.0],
        ]),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.95,
      },
      facts,
      candidates,
      new AgentState(),
      plan,
      { pageUrl: page.url, page },
    );
    expect(decision.kind).toBe("act");
    expect(decision.candidate?.raw.id).toBe("plus");

    // If only finalizing clicks exist, arbiter refuses DONE and returns stuck instead of clicking Pay/Book.
    const onlyFinal = candidates.filter((c) => c.raw.id !== "plus");
    const blocked = decideWithArbiter(
      {
        goalDone: 0.99,
        hasBlocker: 0,
        scores: new Map([
          [byId("book"), 4.0],
          [byId("pay"), 4.0],
        ]),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.95,
      },
      facts,
      onlyFinal,
      new AgentState(),
      plan,
      { pageUrl: page.url, page },
    );
    expect(blocked.kind).toBe("stuck");
  });

  test("VisionFallback hard-blocks click_box on finalizing button when a numeric plan value mismatches", async () => {
    const acts: Action[] = [];
    const page: Page = {
      url: "https://hotel.test/book",
      title: "Book",
      text: "Guests: 1",
      w: 1280,
      h: 720,
      actions: [],
    };
    const browser: Actor = {
      observe: async () => page,
      fresh: async () => true,
      act: async (a) => {
        acts.push(a);
      },
      screenshotJpeg: async () => "AAAA",
      inspectPoint: async () => ({ tag: "button", role: "button", label: "Confirm Booking", change: "form" }),
    };
    const policy: Policy = {
      name: "jev",
      calls: [],
      config: () => ({}),
      perceive: async () => ({
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map(),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      }),
      locateBox: async () => ({
        visible: 0.95,
        confidence: 0.95,
        box: { left: 0.4, right: 0.6, top: 0.4, bottom: 0.5 },
      }),
    };
    const recorder = new Recorder(join(tmpPath(), "vision-num.jsonl"));
    const run = new Attempt({
      browser,
      policy,
      plan: { goal: "Book for 3 guests", values: [{ label: "Guests", value: "3" }] },
      recorder,
      history: [],
      onChange: () => {},
      page,
      decisions: 0,
      started: performance.now(),
    });
    const vision = new VisionFallback();
    const res = await vision.tryLocateAndAct(run, { wanted: "Confirm Booking" });
    recorder.close();

    expect(res.handled).toBe(true);
    expect(res.result?.outcome).toBe(ESCALATE);
    expect(res.result?.detail).toContain('"Confirm Booking" was not pressed');
    expect(res.result?.detail).toContain('"Guests" shows 1, but the plan\'s value is 3');
    expect(res.result?.field?.label).toBe("Guests");
    expect(acts).toHaveLength(0);
    expect(readEvents(recorder.path).some((e) => e.type === "value_guard" && e.source === "vision")).toBe(true);
  });

  test("P2-3: VisionFallback refuses fill_box when target DOM node at (cx, cy) is a password field", async () => {
    const acts: Action[] = [];
    const page: Page = {
      url: "https://bank.test/login",
      title: "Login",
      text: "Sign in",
      w: 1280,
      h: 720,
      actions: [],
    };
    const browser: Actor = {
      observe: async () => page,
      fresh: async () => true,
      act: async (a) => {
        acts.push(a);
      },
      screenshotJpeg: async () => "AAAA",
      inspectPoint: async () => ({
        tag: "input",
        role: "textbox",
        label: "Secret",
        change: null,
        isPassword: true,
      }),
    };
    const policy: Policy = {
      name: "jev",
      calls: [],
      config: () => ({}),
      perceive: async () => ({
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map(),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      }),
      locateBox: async () => ({
        visible: 0.95,
        confidence: 0.95,
        box: { left: 0.4, right: 0.6, top: 0.4, bottom: 0.5 },
      }),
    };
    const recorder = new Recorder(join(tmpPath(), "vision-pwd.jsonl"));
    const run = new Attempt({
      browser,
      policy,
      plan: { goal: "Fill secret", values: [] },
      recorder,
      history: [],
      onChange: () => {},
      page,
      decisions: 0,
      started: performance.now(),
    });
    const vision = new VisionFallback();
    const res = await vision.tryLocateAndAct(run, { wanted: "Input field", fillText: "hunter2" });
    recorder.close();

    expect(res.handled).toBe(true);
    expect(res.result?.outcome).toBe(NEEDS_HUMAN);
    expect(res.result?.detail).toContain("password");
    expect(acts).toHaveLength(0);
    expect(readEvents(recorder.path).some((e) => e.type === "vision_password_refused")).toBe(true);
  });
});

describe("P1-4: silent-POST repeat-click hard veto", () => {
  test("hard-vetoes 2nd click of a silent-POST control even after intermediate menu clicks and form fills", async () => {
    let saves = 0;
    let menuOpen = false;
    let note = "ready";
    const pageFor = (): Page => ({
      url: "https://shop.test/order",
      title: "Order",
      text: menuOpen ? "Order\nOne message" : "Order",
      marker: { url: "https://shop.test/order", menuOpen, note },
      actions: [
        { id: "menu", kind: "click", node: 1, role: "button", label: "System Messages" },
        ...(menuOpen ? [{ id: "close", kind: "click", node: 2, role: "button", label: "Close" }] : []),
        { id: "comment", kind: "fill", node: 3, role: "textbox", label: "Comment", value: note },
        { id: "submit", kind: "click", node: 4, role: "button", label: "Submit Comment" },
      ],
    });
    let lastSent = false;
    const browser: Actor = {
      observe: async () => pageFor(),
      fresh: async () => true,
      sentRequest: async () => lastSent,
      act: async (a, _p, text) => {
        lastSent = false;
        if (a.label === "Submit Comment") {
          saves += 1;
          lastSent = true;
        } else if (a.label === "System Messages") {
          menuOpen = true;
        } else if (a.label === "Close") {
          menuOpen = false;
        } else if (a.kind === "fill" && text !== null && text !== undefined) {
          note = text;
        }
      },
    };
    const script = ["Submit Comment", "System Messages", "Close", "Submit Comment"];
    const policy: Policy = {
      name: "scripted",
      calls: [],
      config: () => ({}),
      async perceive(req): Promise<PerceptionResult> {
        const wanted = script.shift();
        const scores = new Map<string, number>();
        if (wanted) {
          const match = req.candidates.find((c) => c.raw.label === wanted);
          if (match) scores.set(match.key, 4.0);
        }
        return { goalDone: 0, hasBlocker: 0, scores, destructive: new Map(), fillValue: null, confidence: 0.9 };
      },
    };

    const recorder = new Recorder(join(tmpPath(), "repeat-click.jsonl"));
    const result = await runAgent(browser, policy, { goal: "Submit comment", values: [] }, recorder);
    recorder.close();

    expect(result.outcome).toBe(STUCK);
    expect(result.detail).toBe(REPEATED_CLICK);
    expect(saves).toBe(1);
    const events = readEvents(recorder.path);
    expect(events.filter((e) => e.type === "repeat_refused")).toHaveLength(1);
  });
});

describe("emptyBodyField", () => {
  const post = { kind: "click", label: "Create submission", region: "main/form" };
  const body = (value: string) => ({ kind: "fill", label: "Body", region: "main/form", value });
  const page = (value: string) => ({ url: "u", actions: [body(value), post] }) as unknown as Page;
  const goal = 'Create a post titled "Meet up" with details "see you on March 15th" and submit it';

  test("finds the empty body of the form being posted when the goal quotes its text", () => {
    expect(emptyBodyField(page(""), goal, post as never)?.label).toBe("Body");
  });

  test("lets the press through when the body is filled, no body text is quoted, or the button posts no form", () => {
    expect(emptyBodyField(page("see you"), goal, post as never)).toBeNull();
    expect(emptyBodyField(page(""), 'Create a post titled "Meet up", then comment "good"', post as never)).toBeNull();
    expect(emptyBodyField(page(""), goal, { ...post, region: "header/form" } as never)).toBeNull();
    expect(emptyBodyField(page(""), goal, { ...post, label: "Upvote" } as never)).toBeNull();
  });
});

describe("Pillar 2: Form-Readiness Contract (direct pivot instead of empty submit)", () => {
  test("findUnfilledFormField prioritizes unused plan values, quoted body, and required fields", () => {
    const submit: Action = { kind: "click", node: 10, label: "Create submission", region: "main/form", change: "form" };
    const title: Action = { kind: "fill", node: 1, label: "Title", region: "main/form", value: "", required: true };
    const body: Action = { kind: "fill", node: 2, label: "Body", region: "main/form", value: "" };
    const page: Page = { url: "https://forum.test/submit", actions: [title, body, submit] };

    const fromPlan = findUnfilledFormField(page, "Submit post", [{ label: "Body", value: "Hello" }], submit);
    expect(fromPlan).toMatchObject({ field: body, suggestedValue: "Hello" });

    const fromQuote = findUnfilledFormField(
      { url: page.url, actions: [{ ...title, value: "Meet" }, body, submit] },
      'Create a post with body "See you soon"',
      [],
      submit,
    );
    expect(fromQuote).toMatchObject({ field: body, suggestedValue: "See you soon" });

    const fromReq = findUnfilledFormField(page, "Submit post", [], submit);
    expect(fromReq).toMatchObject({ field: title });
  });

  test("pivots directly to filling empty quoted body instead of submitting empty after retries", async () => {
    let bodyVal = "";
    let postedWith: string | null = null;
    const browser: Actor = {
      observe: async () => ({
        url: "https://forum.test/submit",
        title: "Submit",
        text: postedWith !== null ? `Posted: ${postedWith}` : "Create submission",
        marker: [bodyVal, postedWith],
        actions: [
          { id: "title", kind: "fill", node: 1, label: "Title", region: "main/form", value: "Meet up" },
          { id: "body", kind: "fill", node: 2, label: "Body", region: "main/form", value: bodyVal },
          {
            id: "post",
            kind: "click",
            node: 3,
            role: "button",
            label: "Create submission",
            region: "main/form",
            change: "form",
          },
        ],
      }),
      fresh: async () => true,
      act: async (a, _p, text) => {
        if (a.kind === "fill" && a.label === "Body") bodyVal = String(text ?? "");
        if (a.kind === "click" && a.label === "Create submission") postedWith = bodyVal;
      },
    };
    const policy: Policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async (req): Promise<PerceptionResult> => {
        const scores = new Map<string, number>();
        const postCand = req.candidates.find((c) => c.raw.label === "Create submission");
        if (postCand) scores.set(postCand.key, 3.5);
        return {
          goalDone: postedWith !== null ? 0.96 : 0,
          hasBlocker: 0,
          scores,
          destructive: new Map(),
          fillValue: null,
          confidence: 0.9,
        };
      },
    };

    const recorder = new Recorder(join(tmpPath(), "form-pivot.jsonl"));
    const res = await runAgent(
      browser,
      policy,
      { goal: 'Create a post titled "Meet up" with body "see you Friday" and submit', values: [] },
      recorder,
    );
    recorder.close();

    expect(res.outcome).toBe(GOAL_REPORTED);
    expect(postedWith).toBe("see you Friday");
  });

  test("returns NEEDS_VALUE when a required empty field has no resolvable value", async () => {
    let submitted = false;
    const browser: Actor = {
      observe: async () => ({
        url: "https://forum.test/submit",
        title: "Submit",
        text: "New post",
        actions: [
          { id: "title", kind: "fill", node: 1, label: "Title", region: "main/form", value: "", required: true },
          {
            id: "post",
            kind: "click",
            node: 2,
            role: "button",
            label: "Create submission",
            region: "main/form",
            change: "form",
          },
        ],
      }),
      fresh: async () => true,
      act: async (a) => {
        if (a.label === "Create submission") submitted = true;
      },
    };
    const policy: Policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async (req): Promise<PerceptionResult> => ({
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map(req.candidates.map((c) => [c.key, c.raw.label === "Create submission" ? 3.5 : 0.5])),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      }),
    };

    const recorder = new Recorder(join(tmpPath(), "form-req.jsonl"));
    const res = await runAgent(browser, policy, { goal: "Create a post", values: [] }, recorder);
    recorder.close();

    expect(res.outcome).toBe(NEEDS_VALUE);
    expect(submitted).toBe(false);
  });
});

describe("guessing on one dropdown", () => {
  const select = (action: string, confidence: number) =>
    ({ attempt: 1, kind: "select", action, confidence, page_changed: true, url: "u" }) as never;
  const stop = (history: never[]) =>
    stopReason(history, { url: "u", actions: [] } as never, 1, { maxActions: 30, maxDecisions: 60 } as never, 0);
  const unsure = ["Country → Chile", "Country → Cuba", "Country → Fiji"].map((a) => select(a, 0.22));

  test("stops after three unsure picks of one field, not after sure ones or different fields", () => {
    expect(stop(unsure)).not.toBeNull();
    expect(stop(["Tags → a", "Tags → b", "Tags → c"].map((a) => select(a, 0.9)))).toBeNull();
    expect(stop([...unsure.slice(0, 2), select("Color → Blue", 0.22)])).toBeNull();
  });
});
