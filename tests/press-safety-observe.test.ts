/**
 * The stage-0 observations (link kind, form, row heading and detail link) describe a candidate to Jev,
 * but they are page text: the code's own word checks must not read them.
 */

import { describe, expect, test } from "vitest";
import { adjustedScore, type ScoreContext } from "../src/agent/arbiter-score.ts";
import { buildAllUsableCandidates } from "../src/agent/facts/candidates.ts";
import type { Action, PerceptionRequest } from "../src/core/types.ts";
import { buildPerceptionRequest } from "../src/policies/perception.ts";

const button = (extra: Record<string, unknown>): Action =>
  ({ id: "b1", kind: "click", node: 1, role: "button", label: "Archive", ...extra }) as unknown as Action;

const OBSERVED = { row_heading: "Preview of the next release", row_link: "/search?q=a+b", form: "preview-form" };

function scoreAfterOnePress(action: Action): number {
  const candidate = buildAllUsableCandidates([action], "archive it")[0];
  if (!candidate) throw new Error("no candidate");
  return adjustedScore(candidate, {
    perception: { scores: new Map([[candidate.key, 4]]), destructive: new Map() },
    facts: {},
    state: {
      valueCache: new Map(),
      revertedFillLabels: new Set(),
      clickedOnce: new Map([[`|${candidate.sig}`, 1]]),
      noEffectCount: new Map(),
      cycles: { vetoed: new Set() },
      searchBoxFilled: false,
      searchSubmitted: false,
    },
    options: {},
    searchPending: false,
    hasEmptyFill: false,
    plan: { goal: "archive it" },
    actionPool: [],
    hasNumericMismatch: false,
  } as unknown as ScoreContext);
}

describe("stage-0 observations and the code's word checks", () => {
  test("a row heading, detail link or form id does not lift the repeat-click penalty", () => {
    expect(scoreAfterOnePress(button(OBSERVED))).toBe(scoreAfterOnePress(button({})));
  });

  test("they do not add a destructive or submit question", () => {
    const candidates = buildAllUsableCandidates(
      [button({ row_heading: "How to delete or send", row_link: "/login", form: "send-form" })],
      "archive it",
    );
    const request = {
      goal: "archive it",
      page: { url: "https://example.test/", title: "t", text: "", actions: [] },
      facts: {},
      candidates,
      history: [],
      values: [],
      goalAllowsDestructive: false,
      doNotSubmit: true,
    } as unknown as PerceptionRequest;
    expect(buildPerceptionRequest("jev-1.16.0", request).destructiveKeys).toEqual([]);
  });

  test("a long detail link keeps the end that tells rows apart in the summary", () => {
    const path = `/organizations/acme-corporation/projects/internal-tooling-platform/components/authentication/issues`;
    const [one, two] = buildAllUsableCandidates(
      [button({ row_link: `${path}/1234` }), button({ id: "b2", node: 2, row_link: `${path}/5678` })],
      "archive it",
    );
    expect(one?.summary).toContain("/issues/1234");
    expect(two?.summary).toContain("/issues/5678");
  });
});
