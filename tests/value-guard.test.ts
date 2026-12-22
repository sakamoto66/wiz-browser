/** The guard on a press that would finalize a number other than the plan's. No model or Chrome. */

import { join } from "node:path";
import { expect, test } from "vitest";
import { type Actor, runAgent } from "../src/agent/index.ts";
import { credentialRefusal, hostActRefusal, mismatch, missingNumericValue } from "../src/agent/value-guard.ts";
import { Recorder } from "../src/core/metrics.ts";
import { Decision, type ModelCall, type Page, type Plan } from "../src/core/types.ts";
import { chooseQuestions, parseChoice } from "../src/policies/tasks/choose.ts";
import { tmpPath } from "./helpers.ts";

const ORDER = { id: "c", kind: "click", label: "Place order", node: 2 };
const FIELD = { id: "f", kind: "fill", label: "Quantity", node: 1, value: "1" };

const values = (label: string, value: string) => [{ label, value }];

test("a field of the value's label that shows another number is a mismatch", () => {
  const page: Page = { text: "", actions: [FIELD] };
  expect(mismatch(page, values("Quantity", "3"))).toEqual({
    label: "Quantity",
    shown: "1",
    wanted: "3",
    source: "field",
  });
  expect(mismatch(page, values("Quantity", "1"))).toBeNull();
  expect(mismatch(page, [...values("Quantity", "3"), ...values("Quantity", "1")])).toBeNull();
});

test("a number under its label in the page text is compared by its value", () => {
  const page: Page = { text: "Thermostat\nTarget temperature:\n21.0 °C\nSave", actions: [] };
  expect(mismatch(page, values("Target temperature", "22 °C"))).toEqual({
    label: "Target temperature",
    shown: "21.0 °C",
    wanted: "22 °C",
    source: "text",
  });
  expect(mismatch(page, values("Target temperature", "21"))).toBeNull();
  expect(mismatch({ text: "Total: $1,200", actions: [] }, values("Total", "1200"))).toBeNull();
});

test("text, dates, phone numbers, and labels the page does not show are not judged", () => {
  const page: Page = { text: "Phone: 03-1234-5678\nGuests\n2 stays found", actions: [FIELD] };
  expect(mismatch(page, values("Phone", "0312345678"))).toBeNull();
  expect(mismatch(page, values("Guests", "3"))).toBeNull();
  expect(mismatch(page, values("Quantity", "three"))).toBeNull();
  expect(mismatch(page, values("Copies", "3"))).toBeNull();
});

/** Presses Place order every time; Jev's answer to whether it finalizes is `score`. */
async function run(score: number, shown = "1") {
  const acts: string[] = [];
  const marked: boolean[] = [];
  const page = (): Page => ({
    url: "u",
    title: "t",
    text: "x",
    actions: [{ ...FIELD, value: shown }, ORDER],
    marker: acts.length,
  });
  const browser: Actor = {
    observe: async () => page(),
    fresh: async () => true,
    act: async (action: Page) => {
      acts.push(action.label);
    },
  };
  let left = 3;
  const policy = {
    name: "jev",
    calls: [] as ModelCall[],
    config: () => ({}),
    choose: async (seen: Page) => {
      marked.push(Boolean(seen.ask_finalizes));
      if (left-- <= 0) return new Decision("DONE");
      const decision = new Decision("CLICK", ORDER);
      if (seen.ask_finalizes) decision.finalizes = score;
      return decision;
    },
  };
  const plan: Plan = { goal: "g", values: values("Quantity", "3") };
  const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
  const result = await runAgent(browser, policy, plan, recorder);
  recorder.close();
  return { result, acts, marked };
}

test("a finalizing press with another number is not made, and the third one goes to the host", async () => {
  const { result, acts } = await run(0.9);
  expect(acts).toEqual([]);
  expect(result.outcome).toBe("ESCALATE");
  expect(result.detail).toContain('"Quantity" shows 1');
});

test("a press that does not finalize is made", async () => {
  const { result, acts } = await run(0.1);
  expect(acts).toHaveLength(3);
  // The page still shows Quantity 1 against the plan's 3, so DONE stays unverified and the attempt stops.
  expect(result.outcome).toBe("STUCK");
  expect(result.detail).toContain('"Quantity" shows 1');
});

test("nothing is asked when the numbers agree", async () => {
  const { acts, marked } = await run(0.9, "3");
  expect(acts).toHaveLength(3);
  expect(marked).not.toContain(true);
});

test("a numeric field in a goal with a number but no plan value is asked for up front", () => {
  const page: Page = { text: "", actions: [FIELD, ORDER] };
  const goal = "Order 3 Notebooks: set the quantity to 3 and press Place order";
  const missing = missingNumericValue(page, { goal, items: [], values: [] });
  expect(missing?.field).toMatchObject({ label: "Quantity", value: "1" });
  expect(missing?.detail).toContain('"Quantity" shows 1');
  expect(missingNumericValue(page, { goal, items: [], values: values("Quantity", "3") })).toBeNull();
  // A non-numeric plan value does not count: the guard only compares numbers.
  expect(missingNumericValue(page, { goal, items: [], values: values("Quantity", "three") })).not.toBeNull();
  // No number in the goal: nothing is asked.
  expect(missingNumericValue(page, { goal: "Order Notebooks", items: [], values: [] })).toBeNull();
  // A spinbutton qualifies even while empty; an empty text field (a date) does not.
  const spin: Page = {
    text: "",
    actions: [{ id: "s", kind: "fill", label: "Guests", node: 3, role: "spinbutton", value: "" }],
  };
  expect(missingNumericValue(spin, { goal: "Book for 2 guests", items: [], values: [] })?.field.label).toBe("Guests");
  const date: Page = {
    text: "",
    actions: [
      { id: "d", kind: "fill", label: "Delivery date", node: 4, role: "textbox", value: "", placeholder: "DD/MM/YYYY" },
    ],
  };
  expect(missingNumericValue(date, { goal: "Schedule for March 4, 2026", items: [], values: [] })).toBeNull();
});

test("the host-act guard refuses a finalizing press at the wrong number and password-form submits", () => {
  const page: Page = { text: "", actions: [FIELD, ORDER] };
  const plan = { goal: "g", items: [], values: values("Quantity", "3") };
  const click = (label: string, extra: Record<string, unknown> = {}) =>
    new Decision("CLICK", { id: "x", kind: "click", label, node: 9, ...extra });
  expect(hostActRefusal(page, click("Place order"), plan)?.kind).toBe("value");
  expect(hostActRefusal(page, click("Place order"), plan)?.detail).toContain('"Quantity" shows 1');
  // Adjusting the mismatched field itself is the fix, not a refusal.
  expect(hostActRefusal(page, click("Increase quantity"), plan)).toBeNull();
  expect(hostActRefusal(page, click("+"), plan)).toBeNull();
  expect(hostActRefusal(page, click("Quantity"), plan)).toBeNull();
  // Numbers agree: nothing is refused.
  expect(hostActRefusal({ text: "", actions: [{ ...FIELD, value: "3" }] }, click("Place order"), plan)).toBeNull();
  // Fills are not presses.
  expect(hostActRefusal(page, new Decision("TYPE_TEXT", FIELD), plan)).toBeNull();

  const submit = { id: "p", kind: "click", label: "Sign in and place order", node: 5, password_submit: true };
  expect(credentialRefusal(submit, { items: [] })?.kind).toBe("credential");
  // An ordinary submit in a form that merely contains a password field is not a sign-in attempt.
  expect(credentialRefusal({ ...submit, label: "Book" }, { items: [] })).toBeNull();
  expect(hostActRefusal(page, new Decision("CLICK", submit), plan)?.kind).toBe("credential");
  expect(credentialRefusal(submit, { items: [{ actor: "human" }] })).toBeNull();
  expect(
    credentialRefusal(submit, { items: [], instructions: ["The user completed the manual step in the browser."] }),
  ).toBeNull();
});

test("the loop hands password-form sign-in to a person instead of pressing submit", async () => {
  const submit = { id: "p", kind: "click", label: "Sign in and place order", node: 5, password_submit: true };
  async function runWithSubmit(items: NonNullable<Plan["items"]>) {
    const acts: string[] = [];
    const policy = {
      name: "jev",
      calls: [] as ModelCall[],
      config: () => ({}),
      choose: async () => (acts.length === 0 ? new Decision("CLICK", submit) : new Decision("DONE")),
    };
    const browser: Actor = {
      observe: async () => ({ url: "u", title: "t", text: "x", actions: [submit], marker: acts.length }) as Page,
      fresh: async () => true,
      act: async (action: Page) => {
        acts.push(action.label);
      },
    };
    const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
    const result = await runAgent(browser, policy, { goal: "g", items, values: [] }, recorder);
    recorder.close();
    return { result, acts };
  }
  const refused = await runWithSubmit([{ id: "signin", what: "Sign in", done_when: "text:Signed in" }]);
  expect(refused.acts).toEqual([]);
  expect(refused.result.outcome).toBe("NEEDS_HUMAN");
  const allowed = await runWithSubmit([{ id: "signin", what: "Sign in", done_when: "text:Signed in", actor: "human" }]);
  expect(allowed.acts).toEqual([]);
  expect(allowed.result.outcome).toBe("NEEDS_HUMAN");
});

test("the choose request asks about each click only on a marked page, and reads the chosen one's answer", () => {
  const targets = new Map([["CLICK", new Map([["2", ORDER]])]]);
  const plan: Plan = { goal: "g", items: [], values: [] };
  expect(Object.keys(chooseQuestions(plan, targets, new Map(), new Map())[0])).not.toContain("finalizes_2");
  const [questions, operations] = chooseQuestions(plan, targets, new Map(), new Map(), { finalizes: true });
  expect(Object.keys(questions)).toContain("finalizes_2");
  const sure = (choice: string, keys: string[]) => ({
    choice,
    confidence: 1,
    probabilities: Object.fromEntries(keys.map((key) => [key, key === choice ? 1 : 0])),
  });
  const answers = {
    operation: sure("CLICK", Object.keys(operations)),
    click_target: sure("2", ["2", "NOT_VISIBLE"]),
    finalizes_2: { noul: 0.9, confidence: 1 },
  };
  const page: Page = { actions: [FIELD, ORDER] };
  expect(parseChoice(answers, { page, targets, operations }, new Map(), new Map()).finalizes).toBe(0.9);
});

test("a text-derived mismatch is overridden once Vision confirms the value visually and cached per page state", async () => {
  const acts: string[] = [];
  let visionCalls = 0;
  let chooses = 0;
  const page: Page = {
    url: "u/review",
    title: "t",
    text: "Rating\n1 star\nSubmit Review",
    actions: [{ id: "s", kind: "click", label: "Submit Review", node: 2 }],
    marker: 0,
  };
  const browser: Actor = {
    observe: async () => page,
    fresh: async () => true,
    screenshotJpeg: async () => "fake-jpeg",
    act: async (action: Page) => {
      acts.push(action.label);
    },
  };
  const policy = {
    name: "jev",
    calls: [] as ModelCall[],
    config: () => ({}),
    verifyVisualClaims: async (_jpeg: string, claims: string[]) => {
      visionCalls += 1;
      return new Map(claims.map((c) => [c, { verdict: "MET" as const, confidence: 0.95 }]));
    },
    choose: async () => {
      chooses += 1;
      if (chooses === 1) {
        const d = new Decision("CLICK", { id: "s", kind: "click", label: "Submit Review", node: 2 });
        d.finalizes = 1;
        return d;
      }
      return new Decision("DONE");
    },
  };
  const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
  const result = await runAgent(
    browser,
    policy,
    { goal: "Submit 3-star review", values: values("Rating", "3") },
    recorder,
  );
  recorder.close();
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(acts).toEqual(["Submit Review"]);
  expect(visionCalls).toBe(1);
});

test("a text-derived mismatch stays armed when Vision says NOT_MET, and field mismatches skip Vision", async () => {
  const runCase = async (page: Page, label: string) => {
    let visionCalls = 0;
    const acts: string[] = [];
    const browser: Actor = {
      observe: async () => page,
      fresh: async () => true,
      screenshotJpeg: async () => "fake-jpeg",
      act: async (action: Page) => {
        acts.push(action.label);
      },
    };
    const policy = {
      name: "jev",
      calls: [] as ModelCall[],
      config: () => ({}),
      verifyVisualClaims: async (_jpeg: string, claims: string[]) => {
        visionCalls += 1;
        return new Map(claims.map((c) => [c, { verdict: "NOT_MET" as const, confidence: 0.1 }]));
      },
      choose: async () => {
        const d = new Decision("CLICK", ORDER);
        d.finalizes = 0.9;
        return d;
      },
    };
    const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
    const result = await runAgent(browser, policy, { goal: "g", values: values(label, "3") }, recorder);
    recorder.close();
    return { result, acts, visionCalls };
  };

  const textCase = await runCase(
    { url: "u", title: "t", text: "Rating\n1 star", actions: [ORDER], marker: 0 },
    "Rating",
  );
  expect(textCase.result.outcome).toBe("ESCALATE");
  expect(textCase.acts).toEqual([]);
  expect(textCase.visionCalls).toBe(1);

  const fieldCase = await runCase({ url: "u", title: "t", text: "", actions: [FIELD, ORDER], marker: 0 }, "Quantity");
  expect(fieldCase.result.outcome).toBe("ESCALATE");
  expect(fieldCase.acts).toEqual([]);
  expect(fieldCase.visionCalls).toBe(0);
});
