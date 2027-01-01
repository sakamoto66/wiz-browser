/** Stage 1b (page-facts design §4): a fill is judged by what the field shows, not by character equality:
 * kept / reformatted (same number or date, phone digits regrouped) / reverted to the pre-fill value or
 * empty / corrected to a third value / unknown (masked). A corrected number or date blocks confirming
 * only when a host `values` entry names that field; a corrected text field never does. A corrected fill
 * is not entered as filled (the field can be filled again, and its candidate says what it corrected to)
 * unless the same value was already corrected in that field once before. */

import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { decideWithArbiter } from "../src/agent/arbiter.ts";
import { Attempt } from "../src/agent/attempt.ts";
import { blurVerifyAfterFill, classifyFillOutcome } from "../src/agent/blur-verify.ts";
import { runStepExecution } from "../src/agent/execute.ts";
import { buildAllUsableCandidates } from "../src/agent/facts/candidates.ts";
import { extractDomFacts } from "../src/agent/facts/dom-facts.ts";
import { type Actor, Budget, runAgent } from "../src/agent/index.ts";
import { AgentState } from "../src/agent/state.ts";
import { findNumericMismatch } from "../src/agent/value-guard.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Action, Page, PerceptionRequest, Plan, Policy, StepFacts } from "../src/core/types.ts";
import { readEvents, tmpPath } from "./helpers.ts";

const field = (value: string, extra: Partial<Action> = {}): Action =>
  ({ id: "f", kind: "fill", node: 1, role: "spinbutton", label: "Quantity", value, ...extra }) as Action;

const actorShowing = (before: Action, shown: string): Pick<Actor, "observe" | "evaluate"> => ({
  evaluate: async () => "blurred",
  observe: async () => ({
    url: "https://a.test/",
    actions: [{ ...before, value: shown }],
  }),
});

describe("classifyFillOutcome", () => {
  test("kept when the text is unchanged, reformatted when the number or date reads the same", () => {
    expect(classifyFillOutcome({ typed: "3", observed: "3", before: "1" })).toBe("kept");
    expect(classifyFillOutcome({ typed: "1000", observed: "1,000", before: "" })).toBe("reformatted");
    expect(classifyFillOutcome({ typed: "1,000", observed: "1000", before: "" })).toBe("reformatted");
    expect(classifyFillOutcome({ typed: "$1,200", observed: "1200", before: "" })).toBe("reformatted");
    expect(classifyFillOutcome({ typed: "2027-01-08", observed: "08/01/2027", before: "" })).toBe("reformatted");
    expect(classifyFillOutcome({ typed: "2027-01-08", observed: "January 8, 2027", before: "" })).toBe("reformatted");
    // Full-width digits are the same number.
    expect(classifyFillOutcome({ typed: "1000", observed: "１０００", before: "" })).toBe("reformatted");
  });

  test("a phone number regrouped with the same digit sequence is reformatted, a changed digit is corrected", () => {
    expect(classifyFillOutcome({ typed: "090-1234-5678", observed: "090 1234 5678", before: "" })).toBe("reformatted");
    expect(classifyFillOutcome({ typed: "090-1234-5678", observed: "09012345679", before: "" })).toBe("corrected");
  });

  test("reverted is the pre-fill value or empty; a third value is corrected", () => {
    expect(classifyFillOutcome({ typed: "3", observed: "1", before: "1" })).toBe("reverted");
    expect(classifyFillOutcome({ typed: "Taro", observed: "", before: "" })).toBe("reverted");
    expect(classifyFillOutcome({ typed: "99", observed: "10", before: "" })).toBe("corrected");
    expect(classifyFillOutcome({ typed: "Tokyo", observed: "Tokyo (HND)", before: "" })).toBe("corrected");
    // No pre-fill value recorded: only empty can be a revert.
    expect(classifyFillOutcome({ typed: "3", observed: "1" })).toBe("corrected");
    expect(classifyFillOutcome({ typed: "3", observed: "", before: undefined })).toBe("reverted");
  });

  test("reformatted wins over a textual return to the pre-fill value, and masked is unknown", () => {
    // The field already showed 1,000; typing 1000 and seeing 1,000 back is the wanted number, not a revert.
    expect(classifyFillOutcome({ typed: "1000", observed: "1,000", before: "1,000" })).toBe("reformatted");
    expect(classifyFillOutcome({ typed: "Taro", observed: "<redacted>", before: "" })).toBe("unknown");
  });

  test("an ambiguous number keeps its decimal reading, an ambiguous date may match either reading", () => {
    // 1.299 read as the decimal 1.299 (the commit-blocking reading): 1299 is a different value.
    expect(classifyFillOutcome({ typed: "1.299", observed: "1299", before: "" })).toBe("corrected");
    // 05/06/2027 has two readings; the page showing one of them in ISO form is a reformat, not a correction.
    expect(classifyFillOutcome({ typed: "05/06/2027", observed: "2027-06-05", before: "" })).toBe("reformatted");
    expect(classifyFillOutcome({ typed: "05/06/2027", observed: "2027-06-06", before: "" })).toBe("corrected");
  });
});

describe("blurVerifyAfterFill outcomes", () => {
  test("a reformatted value is not a revert and carries no record", async () => {
    const before = field("");
    const res = await blurVerifyAfterFill(actorShowing(before, "1,000"), before, "1000", 1);
    expect(res.outcome).toBe("reformatted");
    expect(res.reverted).toBe(false);
    expect(res.record).toBeUndefined();
    expect(res.corrected).toBeUndefined();
  });

  test("a corrected value is not a revert but reports the typed and shown values", async () => {
    const before = field("");
    const res = await blurVerifyAfterFill(actorShowing(before, "10"), before, "99", 1);
    expect(res.outcome).toBe("corrected");
    expect(res.reverted).toBe(false);
    expect(res.corrected).toEqual({ label: "Quantity", typed: "99", shown: "10", kind: "number" });
  });

  test("returning to the pre-fill value is a revert with the old record shape", async () => {
    const before = field("1");
    const res = await blurVerifyAfterFill(actorShowing(before, "1"), before, "3", 1);
    expect(res.outcome).toBe("reverted");
    expect(res.reverted).toBe(true);
    expect(res.record).toEqual({ label: "Quantity", typed: "3", revertedTo: "1", step: 1 });
  });
});

describe("corrected fills in StepFacts", () => {
  test("a corrected fill is a fact, and a later kept fill of the same field clears it", async () => {
    const state = new AgentState();
    const page: Page = { url: "https://a.test/", actions: [] };
    const factsOf = () => extractDomFacts({ page, goal: "g", candidates: [], state });
    expect((await factsOf()).correctedFills).toBeUndefined();

    state.noteCorrectedFill({ label: "Quantity", typed: "99", shown: "10", kind: "number" });
    expect((await factsOf()).correctedFills).toEqual([{ label: "Quantity", typed: "99", shown: "10", kind: "number" }]);

    state.clearCorrectedFill("Quantity");
    expect((await factsOf()).correctedFills).toBeUndefined();
  });
});

describe("findNumericMismatch with dates", () => {
  const pageWith = (value: string): Page => ({
    url: "https://a.test/",
    actions: [{ id: "d", kind: "fill", label: "Check-out", value }],
  });

  test("a host date value the field no longer shows blocks; the same date in another format does not", () => {
    const wanted = [{ label: "Check-out", value: "2027-01-08" }];
    expect(findNumericMismatch(pageWith("2027-01-09"), wanted)).toEqual({
      label: "Check-out",
      shown: "2027-01-09",
      wanted: "2027-01-08",
      source: "field",
    });
    expect(findNumericMismatch(pageWith("08/01/2027"), wanted)).toBeNull();
    expect(findNumericMismatch(pageWith("2027-01-08"), wanted)).toBeNull();
    expect(findNumericMismatch(pageWith(""), wanted)).toBeNull();
  });

  test("a corrected date stops DONE in the arbiter when a host value names the field", async () => {
    const page = pageWith("2027-01-09");
    const plan: Plan = { goal: "Book it", values: [{ label: "Check-out", value: "2027-01-08" }] };
    const state = new AgentState();
    const facts = await extractDomFacts({ page, goal: plan.goal, candidates: [], state });
    const decision = decideWithArbiter(
      { goalDone: 0.99, hasBlocker: 0, scores: new Map(), destructive: new Map(), fillValue: null, confidence: 0.95 },
      facts,
      [],
      state,
      plan,
      { pageUrl: page.url, page },
    );
    expect(decision.kind).not.toBe("done");
  });
});

describe("runAgent with a field that rewrites the typed value", () => {
  const setup = (rewrite: (typed: string) => string, label = "Quantity") => {
    let shown = "";
    let pressed = 0;
    const qty: Action = { id: "q", kind: "fill", node: 1, role: "spinbutton", label, value: "" };
    const book: Action = { id: "book", kind: "click", node: 2, role: "button", label: "Place order" };
    const page = (): Page =>
      ({
        url: "https://shop.test/item",
        title: "Item",
        text: `${label}: ${shown}`,
        marker: [shown, pressed],
        actions: [{ ...qty, value: shown }, book],
      }) as Page;
    const browser: Actor = {
      observe: async () => page(),
      evaluate: async () => "blurred",
      fresh: async () => true,
      act: async (a: Action, _p: Page, text?: string | null) => {
        if (a.kind === "fill") shown = rewrite(String(text ?? ""));
        if (a.kind === "click") pressed += 1;
      },
    };
    const seenFacts: StepFacts[] = [];
    const policy: Policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async (req: PerceptionRequest) => {
        seenFacts.push({ ...req.facts });
        const scores = new Map<string, number>();
        for (const c of req.candidates) {
          scores.set(c.key, c.raw.label === label ? (shown ? 0.5 : 4.0) : shown ? 4.0 : 0.5);
        }
        return {
          goalDone: shown ? 0.95 : 0,
          hasBlocker: 0,
          scores,
          destructive: new Map(),
          fillValue: shown ? null : "99",
          confidence: 0.9,
        };
      },
    };
    return { browser, policy, seenFacts, pressed: () => pressed };
  };

  test("99 clamped to 10: the fact reaches Jev, nothing is marked reverted, and Place order is never pressed", async () => {
    const { browser, policy, seenFacts, pressed } = setup((typed) => String(Math.min(Number(typed), 10)));
    const log = join(tmpPath(), "fill-corrected.jsonl");
    const recorder = new Recorder(log);
    const res = await runAgent(
      browser,
      policy,
      { goal: "Set Quantity to 99 and press Place order", values: [{ label: "Quantity", value: "99" }] },
      recorder,
      new Budget(6, 12),
    );
    recorder.close();
    expect(res.outcome).not.toBe("GOAL_REPORTED");
    expect(pressed()).toBe(0);
    expect(seenFacts.some((f) => f.correctedFills?.[0]?.shown === "10")).toBe(true);
    expect(seenFacts.every((f) => f.revertedOnBlurFields.length === 0)).toBe(true);
    const events = readEvents(log);
    expect(events.some((e) => e.type === "fill_corrected" && e.label === "Quantity")).toBe(true);
    expect(events.some((e) => e.type === "blur_revert")).toBe(false);
  });

  test("1000 shown as 1,000 finishes normally with no revert recorded", async () => {
    const { browser, policy, seenFacts } = setup((typed) => (typed === "1000" ? "1,000" : typed), "Amount");
    const wrapped: Policy = {
      ...policy,
      perceive: async (req) => {
        const base = await policy.perceive?.(req);
        if (!base) throw new Error("stub policy returned nothing");
        return { ...base, fillValue: req.facts.correctedFills ? base.fillValue : "1000", goalDone: base.goalDone };
      },
    };
    // The stub fills "99" for any empty field; Amount needs 1000, so fill through the plan value instead.
    const log = join(tmpPath(), "fill-reformatted.jsonl");
    const recorder = new Recorder(log);
    const res = await runAgent(
      browser,
      wrapped,
      { goal: "Set Amount and finish", values: [{ label: "Amount", value: "1000" }] },
      recorder,
      new Budget(6, 12),
    );
    recorder.close();
    expect(res.outcome).toBe("GOAL_REPORTED");
    expect(seenFacts.every((f) => !f.correctedFills?.length)).toBe(true);
    expect(readEvents(log).some((e) => e.type === "blur_revert")).toBe(false);
  });
});

describe("a corrected fill is not entered as filled, so the field can be filled again", () => {
  test("a date typed into the nights field is corrected, then the same field accepts the right value", async () => {
    let shown = "";
    const fills: string[] = [];
    const seenSummaries: string[] = [];
    const nights: Action = { id: "n", kind: "fill", node: 1, role: "spinbutton", label: "Nights", value: "" };
    const page = (): Page =>
      ({
        url: "https://hotel.test/book",
        title: "Book",
        text: `Nights: ${shown}`,
        marker: [shown],
        actions: [{ ...nights, value: shown }],
      }) as Page;
    const browser: Actor = {
      observe: async () => page(),
      evaluate: async () => "blurred",
      fresh: async () => true,
      act: async (a: Action, _p: Page, text?: string | null) => {
        if (a.kind !== "fill") return;
        const typed = String(text ?? "");
        fills.push(typed);
        // A numeric field keeps only the digits of what was typed into it.
        shown = typed.replaceAll("/", "").replaceAll("-", "");
      },
    };
    const policy: Policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async (req: PerceptionRequest) => {
        seenSummaries.push(...req.candidates.map((c) => c.summary));
        const scores = new Map<string, number>();
        for (const c of req.candidates) scores.set(c.key, c.raw.label === "Nights" ? 4 : 0);
        return {
          goalDone: shown === "2" ? 0.95 : 0,
          hasBlocker: 0,
          scores,
          destructive: new Map(),
          // First the mistaken date; after the correction, no fillValue: the plan value must resolve
          // (a cached corrected value would be typed again instead).
          fillValue: shown === "" ? "2027/01/15" : null,
          confidence: 0.9,
        };
      },
    };
    const log = join(tmpPath(), "fill-corrected-refill.jsonl");
    const recorder = new Recorder(log);
    const res = await runAgent(
      browser,
      policy,
      { goal: "Book the stay", values: [{ label: "Nights", value: "2" }] },
      recorder,
      new Budget(8, 16),
    );
    recorder.close();
    expect(res.outcome).toBe("GOAL_REPORTED");
    expect(fills).toEqual(["2027/01/15", "2"]);
    expect(seenSummaries.some((s) => s.includes('corrected_to="20270115"'))).toBe(true);
    expect(seenSummaries.every((s) => !s.includes("REVERTED_ON_BLUR_DO_NOT_TYPE"))).toBe(true);
    expect(readEvents(log).some((e) => e.type === "blur_revert")).toBe(false);
  });

  test("the candidate for a corrected field says what it corrected to, without a do-not-type mark", () => {
    const actions: Action[] = [
      { id: "n", kind: "fill", node: 1, role: "spinbutton", label: "Nights", value: "20270115" },
    ];
    const corrected = new Map([
      ["Nights", { label: "Nights", typed: "2027/01/15", shown: "20270115", kind: "text" as const }],
    ]);
    const candidates = buildAllUsableCandidates(actions, "Book the stay", new Set(), new Map(), new Set(), corrected);
    const nights = candidates.find((c) => c.raw.label === "Nights");
    expect(nights?.summary).toContain('corrected_from="2027/01/15"');
    expect(nights?.summary).toContain('corrected_to="20270115"');
    expect(nights?.summary).not.toContain("REVERTED_ON_BLUR_DO_NOT_TYPE");
    expect(nights?.revertedOnBlur).toBeUndefined();
  });

  test("the same value corrected twice in one field is entered as filled from the second time", async () => {
    let shown = "";
    const page = (): Page =>
      ({
        url: "https://shop.test/item",
        title: "Item",
        text: `Quantity: ${shown}`,
        marker: [shown],
        actions: [{ id: "q", kind: "fill", node: 1, role: "spinbutton", label: "Quantity", value: shown }],
      }) as Page;
    const browser: Actor = {
      observe: async () => page(),
      evaluate: async () => "blurred",
      fresh: async () => true,
      act: async (a: Action, _p: Page, text?: string | null) => {
        if (a.kind === "fill") shown = String(Math.min(Number(text ?? 0), 10));
      },
    };
    const policy: Policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async () => ({
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map(),
        destructive: new Map(),
        fillValue: null,
        confidence: 0,
      }),
    };
    const recorder = new Recorder(join(tmpPath(), "fill-corrected-twice.jsonl"));
    const run = new Attempt({
      browser,
      policy,
      plan: { goal: "Set Quantity", values: [] },
      recorder,
      history: [],
      onChange: () => {},
      page: page(),
      decisions: 0,
      started: performance.now(),
    });
    const state = new AgentState();
    const url = "https://shop.test/item";
    // The field is empty again before each fill below, so each fill is corrected on its own terms.
    const fillValue = async (text: string) => {
      shown = "";
      run.page = page();
      const action = (run.page.actions as Action[])[0];
      const res = await runStepExecution(
        run,
        state,
        { operation: "FILL", action, text },
        "fill:Quantity",
        run.history.length + 1,
        "test",
        [],
        {},
      );
      run.page = res.page;
      return res;
    };

    await fillValue("99");
    // First correction: not entered — nothing cached as this field's value.
    expect(state.getCachedValue("Quantity", "", url)).toBeUndefined();
    expect(state.correctedFillFacts()).toEqual([{ label: "Quantity", typed: "99", shown: "10", kind: "number" }]);

    await fillValue("100");
    // A different corrected value does not count toward the repeat: still not entered.
    expect(state.getCachedValue("Quantity", "", url)).toBeUndefined();

    await fillValue("99");
    // Second correction of the same value: entered as filled now, and the fact is kept.
    expect(state.getCachedValue("Quantity", "", url)).toBe("10");
    expect(state.correctedFillFacts()).toEqual([{ label: "Quantity", typed: "99", shown: "10", kind: "number" }]);
    recorder.close();
  });
});
