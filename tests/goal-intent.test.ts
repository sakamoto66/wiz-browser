import { expect, test } from "vitest";
import { shownDiff } from "../src/agent/facts/diff.ts";
import {
  askedPresses,
  askedScan,
  asksForAnswerOnly,
  asksSeparateJobs,
  countsIn,
  messagesToLookUp,
  notePressCounts,
  readsReviews,
  scanMode,
  withSkipped,
} from "../src/agent/goal-intent.ts";
import type { ActionCandidate, HistoryEntry } from "../src/core/types.ts";
import { shownHistory } from "../src/policies/base.ts";

/** Jev's answers by question key; records the purpose of every call. */
function jev(scores: Record<string, number>) {
  const asked: string[] = [];
  const scoreNoul = async (_state: unknown, items: { key: string }[], purpose = "noul") => {
    asked.push(purpose);
    return new Map(items.map((item) => [item.key, scores[item.key] ?? 0]));
  };
  return { asked, scoreNoul };
}

test("the list scan follows Jev's reading of the goal, not its words", async () => {
  const goal = "Take the most affordable tier.";
  expect(await scanMode(jev({ cheapest: 0.9 }), goal)).toBe("lowest_price");
  expect(await scanMode(jev({ cheapest: 0.9, narrowed: 0.8 }), goal)).toBeNull();
  expect(await scanMode(jev({ cheapest: 0.6 }), goal)).toBeNull();
  expect(await scanMode(jev({ every: 0.9, send: 0.9 }), goal)).toBe("collect");
  expect(await scanMode(jev({ every: 0.9, send: 0.3 }), goal)).toBeNull();
  expect(await scanMode({}, goal)).toBeNull();
});

test("a goal not to submit starts no scan and asks nothing", async () => {
  const policy = jev({ cheapest: 1 });
  expect(await scanMode(policy, "Choose the cheapest plan but do not submit.")).toBeNull();
  expect(policy.asked).toEqual([]);
});

test("Jev reads the goal once, and only for a page with a list", async () => {
  const policy = jev({ cheapest: 0.9 });
  const known = {};
  expect(await askedScan(policy, "g", known, async () => false)).toBeNull();
  expect(policy.asked).toEqual([]);
  expect(await askedScan(policy, "g", known, async () => true)).toBe("lowest_price");
  expect(await askedScan(policy, "g", known, async () => true)).toBe("lowest_price");
  expect(policy.asked).toEqual(["goal_scan"]);
});

test("another job is asked for once", async () => {
  const policy = jev({ unrelated: 0.9 });
  const known = {};
  expect(await asksSeparateJobs(policy, "g", known)).toBe(true);
  expect(await asksSeparateJobs(policy, "g", known)).toBe(true);
  expect(policy.asked).toEqual(["goal_jobs"]);
  expect(await asksSeparateJobs(jev({ unrelated: 0.2 }), "g", {})).toBe(false);
  expect(await asksSeparateJobs({}, "g", {})).toBe(false);
});

test("a completion names the pages it passed over for their sign-in", () => {
  expect(withSkipped("done", new Set())).toBe("done");
  expect(withSkipped(null, new Set(["https://a.test/login"]))).toBe(
    "done; NOT done, sign-in required at https://a.test/login",
  );
});

test("reading every review completes only a goal that reads them", () => {
  expect(readsReviews("Which reviewers mention the price?")).toBe(true);
  expect(readsReviews("List the reviews that mention the price.")).toBe(true);
  expect(readsReviews("Write a review with five stars.")).toBe(false);
  expect(readsReviews("Fill the form and keep it ready for review.")).toBe(false);
});

test("a model sees no password text and no upload path in the history", () => {
  const step = (kind: string, action: string, text: string) => ({ kind, action, text }) as HistoryEntry;
  const history = [step("fill", "Password", "hunter2"), step("upload", "Resume", "/home/x/cv.pdf")];
  const shown = JSON.stringify(shownHistory(history, [{ label: "my resume", value: "/home/x/cv.pdf" }], "u"));
  expect(shown).not.toContain("hunter2");
  expect(shown).not.toContain("/home/x");
  expect(shown).toContain("my resume");
});

test("only a question is completed by already having the answer", () => {
  expect(asksForAnswerOnly("Which reviewers mention the price?")).toBe(true);
  expect(asksForAnswerOnly("Show the fourth photo and press Use this photo.")).toBe(false);
});

test("a model sees only the first controls a long page changed", () => {
  const sigs = Array.from({ length: 420 }, (_, i) => `click:Item ${i}`);
  const diff = { urlChanged: false, titleChanged: false, pageChanged: true, tabsDelta: 0 };
  const shown = shownDiff({ ...diff, newlyAppearedSigs: sigs, disappearedSigs: sigs });
  expect(shown.newlyAppearedSigs).toHaveLength(12);
  expect(shown.disappearedSigs).toHaveLength(12);
});

test("only the numbers from 2 to 10 in the goal can be press counts", () => {
  expect(countsIn("Add 3 guests, then press Next five times and Save twice.")).toEqual([3, 5, 2]);
  expect(countsIn("同伴者を３名増やして。")).toEqual([3]);
  expect(countsIn("Add one Sage Cushion 420 to the cart.")).toEqual([]);
});

test("Jev says how often a control is to be pressed", async () => {
  const goal = "Add exactly 3 guests to the party, 2 of them vegetarian.";
  expect(await askedPresses(jev({ times_3: 0.9, times_2: 0.4 }), "Add guest", goal)).toBe(3);
  expect(await askedPresses(jev({ times_3: 0.5 }), "Confirm RSVP", goal)).toBe(0);
  expect(await askedPresses({}, "Add guest", goal)).toBe(0);
  const unasked = jev({});
  expect(await askedPresses(unasked, "Add guest", "Add a guest.")).toBe(0);
  expect(unasked.asked).toEqual([]);
});

test("a count is asked once, and only for a click already made", async () => {
  const policy = jev({ times_3: 0.9 });
  const candidates = [
    { key: "A1", sig: "click:Add guest", raw: { kind: "click", label: "Add guest" } },
    { key: "A2", sig: "click:Confirm", raw: { kind: "click", label: "Confirm" } },
  ] as unknown as ActionCandidate[];
  const known = { pressCounts: new Map<string, number>(), presses: new Map<string, number>() };
  const note = () => notePressCounts(policy, "Add 3 guests.", candidates, known);
  await note();
  expect(policy.asked).toEqual([]);
  known.presses.set("click:Add guest", 1);
  await note();
  await note();
  expect(policy.asked).toEqual(["press_count"]);
  expect([...known.pressCounts]).toEqual([["Add guest", 3]]);
});

test("a question that reaches a write-to-us form composes no message", () => {
  const contact = [{ kind: "fill", label: "What’s on your mind?" }];
  expect(messagesToLookUp("Get the customer service phone number", contact)).toBe(true);
  expect(messagesToLookUp("営業時間を教えてください。", [{ kind: "fill", label: "お問い合わせ内容" }])).toBe(true);
  expect(messagesToLookUp("Get my order status", [{ kind: "fill", label: "Email" }])).toBe(false);
  expect(messagesToLookUp("Send the shop a question about shipping", contact)).toBe(false);
  expect(messagesToLookUp("Ask the shop for a coupon", contact)).toBe(false);
});
