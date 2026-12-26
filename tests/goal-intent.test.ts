import { readdirSync } from "node:fs";
import { expect, test } from "vitest";
import { shownDiff } from "../src/agent/facts/diff.ts";
import { askedPresses, asksForAnswerOnly, messagesToLookUp, readsReviews, scanMode } from "../src/agent/goal-intent.ts";
import type { HistoryEntry } from "../src/core/types.ts";
import { shownHistory } from "../src/policies/base.ts";

test("a list scan acts only when the goal asks for the press or the submission", () => {
  expect(scanMode("Choose the plan with the lowest monthly price.")).toBe("lowest_price");
  expect(scanMode("What is the lowest monthly price of any plan?")).toBeNull();
  expect(scanMode("Do not choose the cheapest plan; report its price.")).toBeNull();
  expect(scanMode("Find every plan with 200 GB under €40 and press Submit.")).toBe("collect");
  expect(scanMode("List every plan with 200 GB under €40.")).toBeNull();
  expect(scanMode("Find every plan with 200 GB under €40, fill the box, but do not submit.")).toBeNull();
});

test("the scanner tasks of tasks/ still start a scan", async () => {
  const names = readdirSync("tasks").filter((name) => /^(plan_(lowest|many|more|pages|virtual)|collect_)/.test(name));
  expect(names.length).toBeGreaterThanOrEqual(12);
  for (const name of names) {
    const { GOAL } = (await import(`../tasks/${name}`)) as { GOAL: string };
    expect(scanMode(GOAL), name).toBe(name.startsWith("plan_") ? "lowest_price" : "collect");
  }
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

test("a count in the goal says how often a control is to be pressed", () => {
  expect(askedPresses("Add guest", "Add 3 guests to the party and press Confirm.")).toBe(3);
  expect(askedPresses("Add guest", "Add three more guests.")).toBe(3);
  expect(askedPresses("Warmer", "Press Warmer 4 times.")).toBe(4);
  expect(askedPresses("Confirm RSVP", "Add 3 guests and press Confirm RSVP.")).toBe(0);
  expect(askedPresses("Add Sage Cushion 420 to cart", "Add one Sage Cushion 420 to the cart.")).toBe(0);
  expect(askedPresses("Add to cart", "Add 420 to the cart.")).toBe(0);
});

test("a question that reaches a write-to-us form composes no message", () => {
  const contact = [{ kind: "fill", label: "What’s on your mind?" }];
  expect(messagesToLookUp("Get the customer service phone number", contact)).toBe(true);
  expect(messagesToLookUp("営業時間を教えてください。", [{ kind: "fill", label: "お問い合わせ内容" }])).toBe(true);
  expect(messagesToLookUp("Get my order status", [{ kind: "fill", label: "Email" }])).toBe(false);
  expect(messagesToLookUp("Send the shop a question about shipping", contact)).toBe(false);
  expect(messagesToLookUp("Ask the shop for a coupon", contact)).toBe(false);
});
