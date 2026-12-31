/** Regressions for the fourth audit, round 2: what the history says about presses of earlier calls. No browser. */

import { expect, test } from "vitest";
import { sentBeforeStop } from "../src/agent/guards.ts";
import type { HistoryEntry, Page } from "../src/core/types.ts";

const page = { url: "https://a.test/", actions: [] } as unknown as Page;
const entry = (action: string, extra: object = {}): HistoryEntry =>
  ({ attempt: 1, kind: "click", operation: "CLICK", action, page_changed: false, ...extra }) as HistoryEntry;
const upvote = entry("Upvote", { page_changed: true, sent_request: true });
const none = [entry("One"), entry("Two"), entry("Three")];
const labels = (history: HistoryEntry[], attempt = 1) => sentBeforeStop(history, page, attempt).map((h) => h.action);

test("clicks that sent a request are kept from a repeat only once a stuck guard ended a call of the attempt", () => {
  expect(labels([upvote, ...none])).toEqual(["Upvote"]);
  // Also when later calls went on from there.
  expect(labels([upvote, ...none, entry("Four", { page_changed: true }), entry("Five")])).toEqual(["Upvote"]);
  expect(labels([upvote, ...none.slice(1)])).toEqual([]);
  // Another attempt starts anew.
  expect(labels([upvote, ...none], 2)).toEqual([]);
});

test("a stuck guard that Vision recovered from in the same call did not end it", () => {
  const found = entry("Icon", { kind: "click_box", page_changed: true, decided_by: "jev:vision" });
  expect(labels([upvote, ...none, found])).toEqual([]);
  expect(labels([upvote, ...none, entry("look left", { kind: "recovery", operation: "AUX_VISUAL_HINT" })])).toEqual([]);
});
