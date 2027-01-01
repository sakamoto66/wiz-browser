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

  test("row heading and detail link reach the summary only when role and label are shared", () => {
    const [only] = buildAllUsableCandidates(
      [button({ row_heading: "Alpha item", row_link: "/items/1001" })],
      "archive it",
    );
    expect(only?.summary).not.toContain("Alpha item");
    expect(only?.summary).not.toContain("/items/1001");
    // The observation itself is unchanged.
    expect(only?.raw.row_heading).toBe("Alpha item");
    expect(only?.raw.row_link).toBe("/items/1001");

    const pair = buildAllUsableCandidates(
      [
        button({ row_heading: "Alpha item", row_link: "/items/1001" }),
        button({ id: "b2", node: 2, row_heading: "Beta item", row_link: "/items/1002" }),
      ],
      "archive it",
    );
    expect(pair[0]?.summary).toContain('row="Alpha item"');
    expect(pair[0]?.summary).toContain('row_link="/items/1001"');
    expect(pair[1]?.summary).toContain('row="Beta item"');
    expect(pair[1]?.summary).toContain('row_link="/items/1002"');
  });

  test("the same label under a different role, or the same node twice, is not a namesake", () => {
    const byRole = buildAllUsableCandidates(
      [
        button({ row_heading: "Alpha item", row_link: "/items/1001" }),
        {
          id: "l1",
          kind: "click",
          node: 2,
          role: "link",
          label: "Archive",
          row_link: "/items/1002",
        } as unknown as Action,
      ],
      "archive it",
    );
    expect(byRole[0]?.summary).not.toContain("/items/1001");

    const sameNode = buildAllUsableCandidates(
      [
        button({ row_heading: "Alpha item", row_link: "/items/1001" }),
        {
          id: "b1h",
          kind: "hover",
          node: 1,
          role: "button",
          label: "Archive",
          row_link: "/items/1001",
        } as unknown as Action,
      ],
      "archive it",
    );
    expect(sameNode[0]?.summary).not.toContain("/items/1001");
  });

  test("secret-named query values are masked in the summary row link, ordinary names are not", () => {
    const summaryOf = (link: string) =>
      buildAllUsableCandidates(
        [
          button({ row_heading: "Alpha item", row_link: link }),
          button({ id: "b2", node: 2, row_heading: "Beta item", row_link: link }),
        ],
        "archive it",
      )[0]?.summary ?? "";

    const first = "/i.php?id=1&token=v1&apiKey=v2&sig=v3&signature=v4&code=v5";
    expect(summaryOf(first)).toContain("id=1");
    expect(summaryOf(first)).toContain("token=***");
    expect(summaryOf(first)).toContain("code=***");
    for (const secret of ["v1", "v2", "v3", "v4", "v5"]) expect(summaryOf(first)).not.toContain(`=${secret}`);

    const second = "/i.php?id=2&client_secret=v6&password=v7&auth=v8&session_id=v9";
    expect(summaryOf(second)).toContain("session_id=***");
    for (const secret of ["v6", "v7", "v8", "v9"]) expect(summaryOf(second)).not.toContain(`=${secret}`);

    // Names merely containing a secret word are not masked: no broad substring matching.
    const ordinary = "/i.php?id=3&monkey=banana&author=alice&codebase=zip";
    expect(summaryOf(ordinary)).toContain("monkey=banana");
    expect(summaryOf(ordinary)).toContain("author=alice");
    expect(summaryOf(ordinary)).toContain("codebase=zip");
    expect(summaryOf(ordinary)).not.toContain("***");

    // The observation itself keeps the query, so rows can still be told apart locally.
    const pair = buildAllUsableCandidates(
      [
        button({ row_heading: "Alpha item", row_link: first }),
        button({ id: "b2", node: 2, row_heading: "Beta item", row_link: first }),
      ],
      "archive it",
    );
    expect(pair[0]?.raw.row_link).toBe(first);
  });

  test("rows differing only in a masked value share the summary row link", () => {
    const pair = buildAllUsableCandidates(
      [
        button({ row_heading: "Same item", row_link: "/item.php?token=aaa&id=1" }),
        button({ id: "b2", node: 2, row_heading: "Same item", row_link: "/item.php?token=bbb&id=1" }),
      ],
      "archive it",
    );
    expect(pair[0]?.summary).toContain('row_link="/item.php?token=***&id=1"');
    expect(pair[1]?.summary).toContain('row_link="/item.php?token=***&id=1"');
    expect(pair[0]?.raw.row_link).not.toBe(pair[1]?.raw.row_link);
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
