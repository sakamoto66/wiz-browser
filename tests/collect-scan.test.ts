/** Collect scan (press-safety section 6): code reads the whole list, chooses and sends
 *  nothing, and stops with `needs_value` naming the answer field; an incomplete or
 *  truncated list escalates instead. Fake Actor only; no browser, no model calls. */

import { join } from "node:path";
import { expect, test } from "vitest";
import { Attempt } from "../src/agent/attempt.ts";
import { type Actor, ESCALATE, NEEDS_VALUE } from "../src/agent/outcomes.ts";
import { runPrePerceptionScans } from "../src/agent/scans.ts";
import { AgentState } from "../src/agent/state.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Page, Plan } from "../src/core/types.ts";
import { applySessionUpdates } from "../src/service/do-updates.ts";
import { tmpPath } from "./helpers.ts";

const answerActions = () => [
  { id: "f1", kind: "fill", node: 90, label: "Plan names", value: "" },
  { id: "s1", kind: "click", node: 91, label: "Submit" },
];

interface RowSpec {
  name: string;
  text: string;
  price: number | null;
  storageGb: number | null;
  featured?: boolean;
}

function scanRun(specs: RowSpec[], withPagerParts = false) {
  const rows = specs.map((s, i) => ({
    key: `${s.name.toLowerCase()}|${i}`,
    name: s.name,
    text: s.text,
    price: s.price,
    storageGb: s.storageGb,
    buttonText: `Choose ${s.name}`,
    href: null,
    pageUrl: "https://plans.test/list?p=1",
    scrollY: 0,
    inFeatured: s.featured ?? false,
  }));
  const sent = { fills: 0, submits: 0 };
  const browser: Actor = {
    observe: async (): Promise<Page> => ({
      url: "https://plans.test/list?p=1",
      title: "Plans",
      text: "Plans",
      scroll: { y: 0, height: 600 },
      h: 600,
      actions: answerActions(),
    }),
    fresh: async () => true,
    act: async (a) => {
      if (a.kind === "fill") sent.fills += 1;
      if (a.label === "Submit") sent.submits += 1;
    },
    goto: async () => {},
    evaluate: async (js: string) => {
      if (js.includes("__wizFind")) return { rows: [], height: 600 };
      if (js.includes("hasVirtualBox")) return { count: 3, hasPrices: true, hasStorage: false, hasVirtualBox: false };
      if (js.includes("__pagerFacts") && withPagerParts) {
        return {
          currentPage: 1,
          maxPage: 3,
          numbers: [1, 2, 3],
          hasNumberSequence: true,
          hasPagerRegion: true,
          hasPrev: false,
          prevDisabled: false,
          hasNextShape: true,
          nextDisabled: false,
          hasUnknownAfterCurrent: false,
          hasLoadMore: false,
          loadMoreDisabled: false,
          partsPresent: true,
          statedTotal: null,
          innerScroll: { found: false, atTop: true, atBottom: true },
        };
      }
      if (js.includes("parseRow")) return { rows, leftOut: false, scrollY: 0, scrollHeight: 600, innerHeight: 600 };
      return { h: 600, rows: rows.length };
    },
  };
  const recorder = new Recorder(join(tmpPath(), "collect-scan.jsonl"));
  const plan: Plan = { goal: "List every matching plan and submit their names", values: [] };
  const run = new Attempt({
    browser,
    policy: {
      name: "stub",
      calls: [],
      config: () => ({}),
      scoreNoul: async (_s: Record<string, unknown>, items: { key: string }[]) => new Map(items.map((i) => [i.key, 0])),
      perceive: async () => ({
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map(),
        destructive: new Map(),
        fillValue: null,
        confidence: 0,
      }),
    },
    plan,
    recorder,
    history: [],
    onChange: () => {},
    page: { url: "https://plans.test/list?p=1", title: "Plans", text: "Plans", actions: answerActions() },
    decisions: 0,
    started: performance.now(),
  });
  const state = new AgentState();
  state.scanMode = "collect";
  return { run, state, recorder, sent, plan, rows };
}

const doneOf = (out: Awaited<ReturnType<typeof runPrePerceptionScans>>) => {
  if (!out || !("done" in out)) throw new Error("expected a done result");
  return out.done;
};

test("a complete list stops with needs_value naming the answer field, and nothing is filled or submitted", async () => {
  const { run, state, recorder, sent, plan } = scanRun([
    { name: "Alpha", text: "Alpha 200 GB €30 in stock", price: 30, storageGb: 200 },
    { name: "Beta", text: "Beta 50 GB €10 out of stock", price: 10, storageGb: 50 },
    { name: "FeaturedPromo", text: "FeaturedPromo 200 GB €5 in stock", price: 5, storageGb: 200, featured: true },
  ]);
  try {
    const done = doneOf(await runPrePerceptionScans(run, state, 1, {}, null));
    expect(done.outcome).toBe(NEEDS_VALUE);
    expect(done.field?.label).toBe("Plan names");
    expect(done.fields?.map((f) => f.label)).toContain("Plan names");
    expect(done.detail).toContain("Choose the rows that meet the goal from list");
    expect(done.detail).toContain("featured");
    // The whole list, in full row text, reaches the host; the featured row is excluded but counted.
    expect(done.list).toMatchObject({ complete: true, count: 2, featured_rows: 1 });
    expect(done.list?.items).toEqual(["Alpha 200 GB €30 in stock", "Beta 50 GB €10 out of stock"]);
    expect(sent).toEqual({ fills: 0, submits: 0 });
    // The scan key is kept, so the host's next call does not scan and stop again.
    expect(plan.scanned).toEqual([`collect\n${plan.goal}`]);
  } finally {
    recorder.close();
  }
});

test("a list truncated when returned escalates instead of asking for a value", async () => {
  const specs: RowSpec[] = Array.from({ length: 501 }, (_, i) => ({
    name: `Plan${i}`,
    text: `Plan${i} 200 GB €${10 + i} in stock`,
    price: 10 + i,
    storageGb: 200,
  }));
  const { run, state, recorder, sent } = scanRun(specs);
  try {
    const done = doneOf(await runPrePerceptionScans(run, state, 1, {}, null));
    expect(done.outcome).toBe(ESCALATE);
    expect(done.detail).toContain("truncated");
    expect(done.list).toMatchObject({ complete: true, truncated: true, count: 501 });
    expect(done.list?.items).toHaveLength(500);
    expect(sent).toEqual({ fills: 0, submits: 0 });
  } finally {
    recorder.close();
  }
});

test("a list that was not read to its end still escalates with the reason", async () => {
  const { run, state, recorder, sent } = scanRun(
    [
      { name: "Alpha", text: "Alpha 200 GB €30 in stock", price: 30, storageGb: 200 },
      { name: "Beta", text: "Beta 50 GB €10 out of stock", price: 10, storageGb: 50 },
    ],
    true,
  );
  try {
    const done = doneOf(await runPrePerceptionScans(run, state, 1, {}, null));
    expect(done.outcome).toBe(ESCALATE);
    expect(done.detail).toContain("not read to its end");
    expect(done.list?.complete).toBe(false);
    expect(sent).toEqual({ fills: 0, submits: 0 });
  } finally {
    recorder.close();
  }
});

test("answering the asked field in other words keeps the collect scan from running again", () => {
  const scanned = ["collect\nCollect every matching plan"];
  const state = (asked: string[]) =>
    ({
      plan: { goal: "Collect every matching plan", scanned: [...scanned], awaiting_value_fields: asked, values: [] },
      check_items: [],
    }) as unknown as Parameters<typeof applySessionUpdates>[0];
  const answered = state(["Plan names"]);
  applySessionUpdates(answered, { goal: "Send these plan names", values: { "Plan names": "Alpha" } });
  expect(answered.plan.scanned).toContain("collect\nSend these plan names");
  // A new goal with no answer to that field is a new list to read.
  const other = state(["Plan names"]);
  applySessionUpdates(other, { goal: "Collect every cheap plan", values: { Search: "x" } });
  expect(other.plan.scanned).toEqual(scanned);
});

test("an answer kept from before a new goal or page does not skip the scan; one given again does", async () => {
  const rows = [{ name: "Alpha", text: "Alpha 200 GB €30 in stock", price: 30, storageGb: 200 }];
  for (const next of [{ goal: "Send the names of the 500 GB plans" }, { url: "https://plans.test/other" }]) {
    for (const again of [false, true]) {
      const { run, state, recorder, plan } = scanRun(rows);
      try {
        plan.values = [{ label: "Plan names", value: "Alpha" }];
        const values = again ? { "Plan names": "Beta" } : undefined;
        applySessionUpdates({ plan, check_items: [] } as unknown as Parameters<typeof applySessionUpdates>[0], {
          ...next,
          values,
        });
        const out = await runPrePerceptionScans(run, state, 1, {}, null);
        if (again) expect(out).toBeNull();
        else expect(doneOf(out).outcome).toBe(NEEDS_VALUE);
      } finally {
        recorder.close();
      }
    }
  }
});

test("after a list could not be handed over whole, a held answer does not skip the scan there", async () => {
  const specs: RowSpec[] = Array.from({ length: 501 }, (_, i) => ({
    name: `Plan${i}`,
    text: `Plan${i} 200 GB €${10 + i} in stock`,
    price: 10 + i,
    storageGb: 200,
  }));
  const { run, state, recorder, sent, plan } = scanRun(specs);
  try {
    expect(doneOf(await runPrePerceptionScans(run, state, 1, {}, null)).outcome).toBe(ESCALATE);
    // The host supplies an answer and words the goal anew: the list is still the one not handed over.
    applySessionUpdates({ plan, check_items: [] } as unknown as Parameters<typeof applySessionUpdates>[0], {
      goal: "Send these plan names",
      values: { "Plan names": "Plan0" },
    });
    const next = new AgentState();
    next.scanMode = "collect";
    const again = doneOf(await runPrePerceptionScans(run, next, 1, {}, null));
    expect(again.outcome).toBe(ESCALATE);
    expect(sent).toEqual({ fills: 0, submits: 0 });
  } finally {
    recorder.close();
  }
});

const PLANS = (count: number): RowSpec[] =>
  Array.from({ length: count }, (_, i) => ({
    name: `Plan${i}`,
    text: `Plan${i} 200 GB €${10 + i} in stock`,
    price: 10 + i,
    storageGb: 200,
  }));

/** One more collect call on the same session, worded with `goal` and holding an answer. */
async function callAgain(run: Attempt, plan: Plan, goal: string) {
  applySessionUpdates({ plan, check_items: [] } as unknown as Parameters<typeof applySessionUpdates>[0], {
    goal,
    values: { "Plan names": "Plan0" },
  });
  const state = new AgentState();
  state.scanMode = "collect";
  return runPrePerceptionScans(run, state, 1, {}, null);
}

test("once the list is handed over whole, a held answer skips the scan there again", async () => {
  const { run, state, recorder, plan, rows } = scanRun(PLANS(501));
  try {
    expect(doneOf(await runPrePerceptionScans(run, state, 1, {}, null)).outcome).toBe(ESCALATE);
    rows.splice(1);
    expect(doneOf(await callAgain(run, plan, "Send these plan names")).outcome).toBe(NEEDS_VALUE);
    expect(await callAgain(run, plan, "Send the chosen plan names")).toBeNull();
  } finally {
    recorder.close();
  }
});

test("a scan kept for an earlier goal does not skip a list that could not be handed over since", async () => {
  const all = PLANS(501);
  const { run, state, recorder, sent, plan, rows } = scanRun(all);
  const first = plan.goal;
  try {
    const grown = rows.splice(1);
    expect(doneOf(await runPrePerceptionScans(run, state, 1, {}, null)).outcome).toBe(NEEDS_VALUE);
    rows.push(...grown);
    applySessionUpdates({ plan, check_items: [] } as unknown as Parameters<typeof applySessionUpdates>[0], {
      goal: "Collect every plan again",
    });
    const next = new AgentState();
    next.scanMode = "collect";
    expect(doneOf(await runPrePerceptionScans(run, next, 1, {}, null)).outcome).toBe(ESCALATE);
    expect(doneOf(await callAgain(run, plan, first)).outcome).toBe(ESCALATE);
    expect(sent).toEqual({ fills: 0, submits: 0 });
  } finally {
    recorder.close();
  }
});
