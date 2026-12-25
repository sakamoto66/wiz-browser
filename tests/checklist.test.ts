/** The checklist: validation, marks, code predicates, Jev verdicts, and the loop that advances it. No Chrome. */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { Checklist, validateItems } from "../src/agent/checklist.ts";
import { type Actor, runAgent } from "../src/agent/index.ts";
import { carriedDone, criterionOf } from "../src/agent/scan-carry.ts";
import { Recorder } from "../src/core/metrics.ts";
import { type ClaimVerdict, Decision, type Item, type Page, type Plan } from "../src/core/types.ts";
import { collectScan } from "../src/scans/collect.ts";
import { applyItemEdits, applySessionUpdates } from "../src/service/do-session.ts";
import { readEvents, tmpPath } from "./helpers.ts";

const ORDER = { id: "c", kind: "click", label: "Place order", node: 2 };

function world(text = "Notebook") {
  let pageText = text;
  const acts: string[] = [];
  const browser: Actor = {
    observe: async () =>
      ({
        url: "u",
        title: "t",
        text: pageText,
        w: 1280,
        h: 720,
        actions: [ORDER],
        marker: acts.length,
      }) as Page,
    fresh: async () => true,
    act: async (action: Page) => {
      acts.push(action.label);
      if (action.label === "Place order") pageText = "Order placed";
    },
  };
  return { browser, acts, text: () => pageText };
}

function recorder() {
  return new Recorder(join(tmpPath(), "run.jsonl"));
}

const plan = (over: Partial<Plan>): Plan => ({ goal: "g", values: [], ...over });

const item = (over: Partial<Item> = {}): Item => ({
  id: "a",
  what: "Place the order",
  done_when: "text:Order placed",
  ...over,
});

test("validateItems accepts a valid checklist and explains every defect", () => {
  expect(
    validateItems([
      { id: "login", what: "Signed in", done_when: "text:Signed in", kind: "condition" },
      { id: "pay", what: "Pay", done_when: "text:Paid", requires: ["login", ["a", "b"]] },
      { id: "a", what: "A", done_when: "text:A" },
      { id: "b", what: "B", done_when: "text:B", actor: "host", type: "event" },
    ]),
  ).toEqual([]);
  expect(
    validateItems([
      { id: "a", what: "A", done_when: "text:A" },
      { id: "a", what: "B", done_when: "x" },
    ]),
  ).toEqual([expect.stringContaining("repeats an id")]);
  expect(validateItems([{ id: "a", what: "", done_when: "" }])).toEqual([
    expect.stringContaining("has no what"),
    expect.stringContaining("has no done_when"),
  ]);
  expect(validateItems([{ id: "a", what: "A", done_when: "text:A", requires: ["b"] }])).toEqual([
    expect.stringContaining('"b" that is not in the checklist'),
  ]);
  expect(validateItems([{ id: "a", what: "A", done_when: "text:A", requires: ["a"] }])).toEqual([
    expect.stringContaining("requires itself"),
  ]);
  expect(
    validateItems([
      { id: "a", what: "A", done_when: "text:A", requires: ["b"] },
      { id: "b", what: "B", done_when: "text:B", requires: ["a"] },
    ]),
  ).toEqual([expect.stringContaining("cycle of requirements")]);
  expect(validateItems([{ id: "a", what: "A", done_when: "text:A", requires: [[]] }])).toEqual([
    expect.stringContaining('empty "or" requirement'),
  ]);
  expect(validateItems(Array.from({ length: 31 }, (_, i) => item({ id: `a${i}` })))).toEqual([
    expect.stringContaining("more than the limit"),
  ]);
});

test("marks read AND of entries and OR inside one entry", () => {
  const p = plan({
    items: [
      { id: "a", what: "A", done_when: "text:A", kind: "condition" },
      { id: "b", what: "B", done_when: "text:B", kind: "condition" },
      { id: "c", what: "C", done_when: "text:C", requires: ["a", ["b", "d"]] },
      { id: "d", what: "D", done_when: "text:D" },
    ],
    checklist: { done: [] },
  });
  const list = new Checklist(p);
  expect(list.marks()).toEqual({ a: "ready", b: "ready", c: "waiting", d: "ready" });
  list.applyVerdicts(new Map([["a", "MET"]]));
  expect(list.marks().c).toBe("waiting"); // still needs b or d
  list.applyVerdicts(new Map([["d", "MET"]]));
  expect(list.marks().c).toBe("ready");
});

test("a code predicate marks a state item done, then undone when it fails", () => {
  const page = (text: string) => ({ url: "u", title: "t", text, w: 1280, h: 720, actions: [] }) as Page;
  const list = new Checklist(plan({ items: [item()] }));
  expect(list.evaluate(page("Notebook"))).toBe(false);
  expect(list.marks().a).toBe("ready");
  expect(list.evaluate(page("Order placed"))).toBe(true);
  expect(list.isDone("a")).toBe(true);
  expect(list.evaluate(page("Notebook"))).toBe(false);
  expect(list.isDone("a")).toBe(false);
  expect(list.unmetForDone()).toEqual([expect.stringContaining("not on the page")]);
});

test("an event item stays done and is carried in plan.checklist", () => {
  const page = (text: string) => ({ url: "u", title: "t", text, w: 1280, h: 720, actions: [] }) as Page;
  const p = plan({ items: [item({ type: "event" })] });
  const first = new Checklist(p);
  first.evaluate(page("Order placed"));
  expect(p.checklist).toEqual({ done: ["a"] });
  const second = new Checklist(p);
  second.evaluate(page("Notebook"));
  expect(second.isDone("a")).toBe(true);
});

test("a natural-language state item follows Jev: MET, then NOT_MET on the next page", () => {
  const list = new Checklist(plan({ items: [item({ what: "Order placed", done_when: "The order is placed." })] }));
  expect(list.askDone(null)).toEqual(["a"]);
  list.applyVerdicts(new Map([["a", "MET"]]));
  expect(list.isDone("a")).toBe(true);
  list.applyVerdicts(new Map([["a", "NOT_MET"]]));
  expect(list.isDone("a")).toBe(false);
  expect(list.unmetForDone()).toEqual([expect.stringContaining("The order is placed.")]);
});

test("a natural-language state item loses its mark when the page changes, but an event item does not", () => {
  const page = (marker: number) => ({ url: "u", title: "t", text: "x", w: 1280, h: 720, actions: [], marker }) as Page;
  const p = plan({
    items: [
      item({ id: "state", what: "State", done_when: "The state holds." }),
      item({ id: "event", what: "Event", done_when: "The event happened.", type: "event" }),
    ],
  });
  const list = new Checklist(p);
  list.evaluate(page(1));
  list.applyVerdicts(
    new Map([
      ["state", "MET"],
      ["event", "MET"],
    ]),
  );
  expect(list.isDone("state")).toBe(true);
  expect(list.isDone("event")).toBe(true);
  list.evaluate(page(2));
  expect(list.isDone("state")).toBe(false);
  expect(list.isDone("event")).toBe(true);
  // An open item always blocks DONE until it has evidence, even when its last verdict went stale.
  expect(list.unmetForDone()).toEqual(['"state" State: not yet verified (The state holds.)']);
});

test("askDone leaves predicate items to code, caps the questions, and puts the focus first", () => {
  const items = Array.from({ length: 10 }, (_, i) =>
    item({ id: `a${i}`, what: `Item ${i}`, done_when: `The item ${i} is done.` }),
  );
  items.push(item({ id: "code", what: "Code", done_when: "text:Order placed" }));
  const list = new Checklist(plan({ items }));
  const asked = list.askDone("a7");
  expect(asked).toHaveLength(8);
  expect(asked[0]).toBe("a7");
  expect(asked).not.toContain("code");
});

test("the attempt stops after steps without progress or repeated choices of one item", () => {
  const list = new Checklist(plan({ items: [item({ done_when: "The order is placed." })] }));
  for (let i = 0; i < 7; i++) {
    list.noteIteration();
    expect(list.stop()).toBeNull();
  }
  list.noteIteration();
  expect(list.stop()).toContain("steps without a checklist item becoming done");

  const chosen = new Checklist(plan({ items: [item({ done_when: "The order is placed." })] }));
  for (let i = 0; i < 2; i++) chosen.noteFocus("a");
  expect(chosen.stop()).toBeNull();
  chosen.noteFocus("a");
  expect(chosen.stop()).toContain("chosen 3 times without becoming done");
});

test("a no-ready checklist gets two recovery selections before it stops", () => {
  const list = new Checklist(plan({ items: [item({ requires: ["external"] })] }));
  expect(list.readyItems()).toHaveLength(0);
  expect(list.stop()).toBeNull();
  list.noteNoReadyPick();
  expect(list.stop()).toBeNull();
  list.noteNoReadyPick();
  expect(list.stop()).toContain("after 2 recovery choices");
});

test("editing the items keeps an event item done and drops a state item's mark", () => {
  const state = {
    plan: plan({
      items: [item({ id: "event", type: "event" }), item({ id: "state" })],
      checklist: { done: ["event", "state"] },
    }),
  } as unknown as Parameters<typeof applySessionUpdates>[0];
  applySessionUpdates(state, {
    checklist: [item({ id: "event", type: "event" }), item({ id: "state" }), item({ id: "new" })],
  });
  expect(state.plan.checklist).toEqual({ done: ["event"] });
  expect(state.plan.items?.map((entry: Item) => entry.id)).toEqual(["event", "state", "new"]);
});

const scanItem = (over: Partial<Item> = {}): Item =>
  item({
    id: "scan",
    kind: "collect",
    what: "Collect every row",
    done_when: "all pages",
    kind_args: { criterion: "every row" },
    ...over,
  });

test("a finished scan stays done on the next call, whatever its type", () => {
  const carried = plan({ items: [scanItem()] });
  new Checklist(carried).completeScan("scan");
  expect(new Checklist(carried).isDone("scan")).toBe(true);
});

test("a finished scan is read again only when what it reads could differ", () => {
  const done = (items: Item[], edit: Record<string, unknown>) => {
    const state = {
      plan: plan({ items, checklist: { done: items.map((entry) => entry.id) } }),
      page: { url: "u" },
    } as unknown as Parameters<typeof applySessionUpdates>[0];
    applySessionUpdates(state, edit as Parameters<typeof applySessionUpdates>[1]);
    return state.plan.checklist?.done;
  };
  const best = scanItem({ id: "best", kind: "compare", requires: ["scan"] });
  const items = [scanItem(), best];
  const filter = item({ id: "filter" });

  expect(done(items, { checklist: [scanItem({ what: "Reworded" }), best, item({ id: "new" })] })).toEqual([
    "scan",
    "best",
  ]);
  expect(done(items, { checklist: [scanItem({ kind_args: { criterion: "other rows" } }), best] })).toEqual([]);
  expect(done(items, { checklist: [filter, scanItem({ requires: ["filter"] }), best] })).toEqual([]);
  expect(done(items, { restart: true })).toEqual([]);
  expect(done(items, { url: "another" })).toEqual([]);
  expect(done(items, { url: "u" })).toEqual(["scan", "best"]);
});

test("scan_resume is cleared when a scan must re-run and kept when its inputs still hold", () => {
  const resumeAfter = (items: Item[], scanResume: Record<string, unknown>, edit: Record<string, unknown>) => {
    const state = {
      plan: plan({ items, checklist: { done: [] }, scan_resume: { ...scanResume } }),
      page: { url: "u" },
    } as unknown as Parameters<typeof applySessionUpdates>[0];
    applySessionUpdates(state, edit as Parameters<typeof applySessionUpdates>[1]);
    return state.plan.scan_resume;
  };
  const best = scanItem({ id: "best", kind: "compare", requires: ["scan"] });
  const other = scanItem({ id: "other" });
  const items = [scanItem(), best, other];
  const filter = item({ id: "filter" });
  const saved = { scan: { url: "u", y: 200 }, best: { url: "u", y: 100 }, other: { url: "u", y: 50 } };

  expect(
    resumeAfter(items, saved, { checklist: [scanItem({ what: "Reworded" }), best, other, item({ id: "new" })] }),
  ).toEqual(saved);
  expect(resumeAfter(items, saved, { url: "u" })).toEqual(saved);
  expect(
    resumeAfter(items, saved, { checklist: [scanItem({ kind_args: { criterion: "other rows" } }), best, other] }),
  ).toEqual({ other: saved.other });
  expect(resumeAfter(items, saved, { checklist: [filter, scanItem({ requires: ["filter"] }), best, other] })).toEqual({
    other: saved.other,
  });
  expect(
    resumeAfter(
      [filter, scanItem({ requires: ["filter"] })],
      { scan: saved.scan },
      { checklist: [item({ id: "filter", done_when: "text:Filtered" }), scanItem({ requires: ["filter"] })] },
    ),
  ).toBeUndefined();
  expect(
    resumeAfter(
      [scanItem(), best],
      { scan: saved.scan, best: saved.best },
      { checklist: [scanItem({ kind_args: { criterion: "other rows" } }), best] },
    ),
  ).toBeUndefined();
  expect(resumeAfter(items, saved, { restart: true })).toBeUndefined();
  expect(resumeAfter(items, saved, { url: "another" })).toBeUndefined();
});

test("every item already true reports the goal without asking Jev", async () => {
  const { browser, acts } = world();
  let chooses = 0;
  const policy = {
    name: "jev",
    calls: [],
    config: () => ({}),
    choose: async () => {
      chooses++;
      return new Decision("DONE");
    },
  };
  const rec = recorder();
  const result = await runAgent(
    browser,
    policy,
    plan({ items: [item({ what: "The notebook is shown", done_when: "text:Notebook" })] }),
    rec,
  );
  rec.close();
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(result.detail).toBe("every checklist item is done");
  expect(result.checklist).toEqual({ done: ["a"], open: [] });
  expect(chooses).toBe(0);
  expect(acts).toEqual([]);
});

test("one ready item is not put to a pick question, and a passing predicate ends the attempt", async () => {
  const { browser, acts } = world();
  let picks = 0;
  let chooses = 0;
  const policy = {
    name: "jev",
    calls: [],
    config: () => ({}),
    pickItem: async () => {
      picks++;
      return { id: "a", confidence: 0.9 };
    },
    choose: async (_page: Page, active: Plan) => {
      chooses++;
      expect(active.marks).toEqual({ a: "ready" });
      expect(active.focus).toBe("a");
      return new Decision("CLICK", ORDER);
    },
  };
  const rec = recorder();
  const planItems = [item()];
  const result = await runAgent(browser, policy, plan({ items: planItems }), rec);
  rec.close();
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(acts).toEqual(["Place order"]);
  expect(picks).toBe(0);
  expect(chooses).toBe(1);
  expect(result.checklist?.done).toEqual(["a"]);
});

test("two ready items are put to a pick question, and the answer focuses the next choice", async () => {
  const { browser, acts } = world();
  const picks: string[] = [];
  const seen: (string | null)[] = [];
  const policy = {
    name: "jev",
    calls: [],
    config: () => ({}),
    pickItem: async (_page: Page, active: Plan) => {
      expect(active.marks).toEqual({ a: "ready", b: "ready" });
      picks.push("asked");
      return { id: "b", confidence: 0.8 };
    },
    choose: async (_page: Page, active: Plan) => {
      seen.push(active.focus ?? null);
      return seen.length === 1 ? new Decision("CLICK", ORDER) : new Decision("DONE");
    },
  };
  const rec = recorder();
  const result = await runAgent(
    browser,
    policy,
    plan({
      items: [
        item({ id: "a", what: "A", done_when: "text:Order placed" }),
        item({ id: "b", what: "B", done_when: "text:Order placed" }),
      ],
    }),
    rec,
  );
  rec.close();
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(acts).toEqual(["Place order"]);
  expect(picks).toEqual(["asked"]);
  expect(seen).toEqual(["b"]);
});

test("a stale item pick is discarded and the checklist is re-evaluated before asking again", async () => {
  const { browser, acts } = world();
  let freshCalls = 0;
  browser.fresh = async () => ++freshCalls !== 2;
  const picks: string[] = [];
  const focuses: (string | null)[] = [];
  const policy = {
    name: "jev",
    calls: [],
    config: () => ({}),
    pickItem: async () => {
      const id = picks.length === 0 ? "a" : "b";
      picks.push(id);
      return { id, confidence: 0.9 };
    },
    choose: async (_page: Page, active: Plan) => {
      focuses.push(active.focus ?? null);
      return new Decision("CLICK", ORDER);
    },
  };
  const rec = recorder();
  const result = await runAgent(browser, policy, plan({ items: [item({ id: "a" }), item({ id: "b" })] }), rec);
  rec.close();
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(picks).toEqual(["a", "b"]);
  expect(focuses).toEqual(["b"]);
  expect(acts).toEqual(["Place order"]);
});

test("a checklist scan item runs its scan handler and then stays done as an event", async () => {
  const { browser, acts } = world();
  const seen: string[] = [];
  const policy = {
    name: "jev",
    calls: [],
    config: () => ({}),
    choose: async () => {
      throw new Error("scan items are handled without a browser choose question");
    },
  };
  const rec = recorder();
  const result = await runAgent(
    browser,
    policy,
    plan({ items: [item({ kind: "compare", kind_args: { criterion: "lowest price" } })] }),
    rec,
    undefined,
    {
      runChecklistAction: async (scanItem, page) => {
        seen.push(`${scanItem.kind}:${scanItem.kind_args?.criterion}`);
        return { page, completed: true };
      },
    },
  );
  rec.close();
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(result.checklist?.done).toEqual(["a"]);
  expect(seen).toEqual(["compare:lowest price"]);
  expect(acts).toEqual([]);
});

test("a checklist scan that stops short of the end does not complete its item", async () => {
  const { browser } = world();
  const policy = {
    name: "jev",
    calls: [],
    config: () => ({}),
    choose: async () => {
      throw new Error("incomplete scans end the attempt without a choose question");
    },
  };
  const rec = recorder();
  const result = await runAgent(
    browser,
    policy,
    plan({ items: [item({ kind: "collect", kind_args: { criterion: "every plan" } })] }),
    rec,
    undefined,
    {
      runChecklistAction: async (_scanItem, page) => ({ page, completed: false, stopped: "limit" }),
    },
  );
  rec.close();
  expect(result.outcome).toBe("STUCK");
  expect(result.detail).toContain("stopped at limit");
  expect(result.checklist?.done).toEqual([]);
  expect(result.checklist?.open.map((openItem) => openItem.id)).toEqual(["a"]);
});

test("applyItemEdits exempts/removes by id and upserts in place or appends", () => {
  const a = item({ id: "a" });
  const b = item({ id: "b" });
  const c = item({ id: "c" });
  const b2 = item({ id: "b", what: "B, revised" });
  const d = item({ id: "d" });
  expect(applyItemEdits([a, b, c], { exempt: ["a"], remove: ["c"], upsert: [b2, d] })).toEqual([b2, d]);
  expect(applyItemEdits([a, b], {})).toEqual([a, b]);
  expect(applyItemEdits([], { upsert: [a] })).toEqual([a]);
});

test("a commit click is refused while an enumeration scan item is still open", async () => {
  const { browser, acts } = world();
  const policy = {
    name: "jev",
    calls: [],
    config: () => ({}),
    choose: async () => new Decision("CLICK", ORDER),
  };
  const logPath = join(tmpPath(), "run.jsonl");
  const rec = new Recorder(logPath);
  const result = await runAgent(
    browser,
    policy,
    plan({
      items: [
        item({ id: "order", what: "Place the order", done_when: "text:Order placed" }),
        item({ id: "scan_all", kind: "collect", kind_args: { criterion: "every row" } }),
      ],
    }),
    rec,
  );
  rec.close();
  expect(acts).toEqual([]);
  expect(result.outcome).toBe("STUCK");
  const guards = readEvents(logPath).filter((event) => event.type === "scan_guard");
  expect(guards.length).toBeGreaterThan(0);
});

/** A list of three pages whose own control moves to the next one; every page fits in one screen. */
function pagedList() {
  let current = 1;
  const gone: string[] = [];
  const pageNow = () =>
    ({
      url: `p${current}`,
      title: "t",
      text: "",
      w: 1280,
      h: 100,
      scroll: { y: 0, h: 100, height: 100 },
      actions: [],
    }) as Page;
  const browser = {
    observe: async () => pageNow(),
    fresh: async () => true,
    act: async () => pageNow(),
    goto: async (url: string) => {
      gone.push(url);
      current = Number(url.slice(1));
    },
    rows: async () => [`Row ${current}`],
  } as never;
  const more = async () => {
    if (current === 3) return null;
    current += 1;
    return pageNow();
  };
  const collector = {
    calls: [],
    collect: async (_page: Page, _plan: Plan, _criterion: string, rows: Array<{ key: string; text: string }>) =>
      new Set(rows.map((row) => row.key)),
  };
  return { browser, more, collector, gone };
}

test("a collect scan that went through the pages comes back to the page it started on", async () => {
  const { browser, more, collector, gone } = pagedList();
  const plan = { goal: "collect rows", values: [], attempt: 1 } as Plan;
  const { collected, page } = await collectScan(browser, collector, plan, "every row", recorder(), { loadMore: more });
  expect(collected.stopped).toBe("bottom");
  expect(collected.items).toEqual(["Row 1", "Row 2", "Row 3"]);
  expect(gone).toEqual(["p1"]);
  expect(page.url).toBe("p1");
});

test("a collect scan stopped short of the last page stays where it stopped, to resume from there", async () => {
  const { browser, more, collector, gone } = pagedList();
  const plan = { goal: "collect rows", values: [], attempt: 1 } as Plan;
  const { collected, page } = await collectScan(browser, collector, plan, "every row", recorder(), {
    loadMore: more,
    maxPages: 1,
  });
  expect(collected.stopped).toBe("pages");
  expect(gone).toEqual([]);
  expect(page.url).toBe("p2");
});

test("a collect scan stopped short resumes from its cursor without re-asking seen rows", async () => {
  const H = 100;
  const HEIGHT = 1000;
  let y = 0;
  const allRows = Array.from({ length: 50 }, (_entry, index) => `Row ${index}`);
  const pageNow = () =>
    ({
      url: "u",
      title: "t",
      text: "",
      w: 1280,
      h: H,
      scroll: { y, h: H, height: HEIGHT },
      actions: [],
    }) as Page;
  const askedScreens: number[] = [];
  const browser = {
    observe: async () => pageNow(),
    fresh: async () => true,
    act: async (action: { delta?: number }) => {
      y = Math.min(HEIGHT - H, Math.max(0, y + (action.delta ?? 0)));
      return pageNow();
    },
    rows: async () => {
      askedScreens.push(y);
      const start = Math.floor(y / 20);
      return allRows.slice(start, start + 6);
    },
  } as never;
  const collector = {
    calls: [],
    collect: async (_page: Page, _plan: Plan, _criterion: string, rows: Array<{ key: string; text: string }>) =>
      new Set(rows.map((row) => row.key)),
  };
  const plan = { goal: "collect rows", values: [], attempt: 1 } as Plan;
  const rec = recorder();

  const first = await collectScan(browser, collector, plan, "every row", rec, { maxScrolls: 2 });
  rec.close();
  expect(first.collected.stopped).toBe("limit");
  expect(first.collected.resume).toBeTruthy();
  expect(first.collected.seen).toBeLessThan(50);

  let collected = first.collected;
  let guard = 0;
  while (collected.stopped !== "bottom" && guard++ < 12) {
    const next = await collectScan(browser, collector, plan, "every row", recorder(), {
      maxScrolls: 2,
      resume: collected.resume ?? null,
    });
    collected = next.collected;
  }
  expect(collected.stopped).toBe("bottom");
  expect(collected.seen).toBe(50);
  expect(collected.matched).toBe(50);
  expect(collected.items).toHaveLength(50);
  expect(collected.resume).toBeUndefined();
  // Resumed runs start mid-list instead of rescanning from the top.
  expect(Math.max(...askedScreens)).toBeGreaterThan(0);
  expect(askedScreens.filter((screenY) => screenY === 0).length).toBeLessThanOrEqual(3);
});

test("an explicit host completion unlocks the dependent item", () => {
  const p = plan({
    items: [
      item({ id: "host", actor: "host", type: "event", done_when: "The host has calculated the total" }),
      item({ id: "submit", done_when: "text:Saved", requires: ["host"] }),
    ],
  });
  const list = new Checklist(p);
  expect(list.readyBy("host")?.id).toBe("host");
  expect(list.applyExternalCompletion(["host"])).toEqual([]);
  expect(list.marks()).toEqual({ host: "done", submit: "ready" });
  expect(list.applyExternalCompletion(["submit"])).toEqual([expect.stringContaining("not assigned")]);
});

test("a DONE with an item judged NOT_MET is rejected; MET on the next DONE ends the attempt", async () => {
  const { browser } = world();
  let chooses = 0;
  const policy = {
    name: "jev",
    calls: [],
    config: () => ({}),
    choose: async () => {
      chooses++;
      const decision = new Decision("DONE");
      decision.itemVerdicts = new Map<string, ClaimVerdict>([["a", chooses === 1 ? "NOT_MET" : "MET"]]);
      return decision;
    },
  };
  const rec = recorder();
  const result = await runAgent(
    browser,
    policy,
    plan({ items: [item({ what: "Order placed", done_when: "The order is placed." })] }),
    rec,
  );
  rec.close();
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(chooses).toBe(2);
  expect(result.checklist?.done).toEqual(["a"]);
});

test("an incomplete checklist item blocks DONE after another item has been completed", async () => {
  const { browser, acts } = world();
  let chooses = 0;
  const policy = {
    name: "jev",
    calls: [],
    config: () => ({}),
    choose: async () => {
      chooses++;
      if (chooses === 1) return new Decision("DONE");
      if (chooses === 2) return new Decision("CLICK", ORDER);
      return new Decision("BLOCKED");
    },
  };
  const rec = recorder();
  const result = await runAgent(
    browser,
    policy,
    plan({
      items: [
        item({ id: "order", what: "Order placed", done_when: "text:Order placed" }),
        item({ id: "receipt", what: "Receipt saved", done_when: "text:Receipt saved" }),
      ],
    }),
    rec,
  );
  rec.close();
  expect(result.outcome).toBe("BLOCKED");
  expect(chooses).toBe(3);
  expect(acts).toEqual(["Place order"]);
});

test("a ready host item and a ready human item stop the attempt for them", async () => {
  for (const [actor, outcome] of [
    ["host", "ESCALATE"],
    ["human", "NEEDS_HUMAN"],
  ] as const) {
    const { browser } = world();
    let chooses = 0;
    const policy = {
      name: "jev",
      calls: [],
      config: () => ({}),
      choose: async () => {
        chooses++;
        return new Decision("DONE");
      },
    };
    const rec = recorder();
    const result = await runAgent(
      browser,
      policy,
      plan({ items: [item({ what: "Outside work", done_when: "text:Done", actor })] }),
      rec,
    );
    rec.close();
    expect(result.outcome).toBe(outcome);
    expect(result.detail).toContain('"a"');
    expect(chooses).toBe(0);
  }
});

test("a pick question answered NONE stops with the open items and the reason", async () => {
  const { browser } = world();
  const policy = {
    name: "jev",
    calls: [],
    config: () => ({}),
    pickItem: async () => ({ id: null, confidence: 0.9 }),
    suggestExemptions: async (_page: Page, _plan: Plan, ids: string[]) =>
      ids.map((id) => ({ id, choice: "EXEMPT" as const, confidence: 0.75 })),
    choose: async () => new Decision("DONE"),
  };
  const rec = recorder();
  const result = await runAgent(
    browser,
    policy,
    plan({ items: [item({ what: "A", done_when: "Do A." }), item({ id: "b", what: "B", done_when: "Do B." })] }),
    rec,
  );
  rec.close();
  expect(result.outcome).toBe("STUCK");
  expect(result.detail).toContain("Jev found no ready checklist item it could advance from this page");
  expect(result.checklist?.open.map((entry) => entry.id)).toEqual(["a", "b"]);
  expect(result.checklist?.stop).toContain("Jev found no ready checklist item it could advance from this page");
  expect(result.checklist?.exemption_suggestions).toEqual([
    { id: "a", choice: "EXEMPT", confidence: 0.75 },
    { id: "b", choice: "EXEMPT", confidence: 0.75 },
  ]);
});

test("without items the plan and the loop are unchanged", async () => {
  const { browser, acts } = world();
  const plans: Plan[] = [];
  const policy = {
    name: "jev",
    calls: [],
    config: () => ({}),
    choose: async (_page: Page, active: Plan) => {
      plans.push(active);
      return acts.length === 0 ? new Decision("CLICK", ORDER) : new Decision("DONE");
    },
  };
  const rec = recorder();
  const result = await runAgent(browser, policy, plan({ goal: "g" }), rec);
  rec.close();
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(result.checklist).toBeUndefined();
  expect(plans.every((entry) => entry.marks === undefined && entry.focus === undefined)).toBe(true);
  expect(readFileSync(rec.path, "utf8")).not.toContain("checklist");
});

test("releaseLastFocus undoes only the latest focus count and stays safe at zero", () => {
  const list = new Checklist(plan({ items: [item({ id: "core", done_when: "8コア is selected." })] }));
  list.releaseLastFocus();
  list.noteFocus("core");
  list.releaseLastFocus();
  list.releaseLastFocus();
  for (let i = 0; i < 2; i++) list.noteFocus("core");
  expect(list.stop()).toBeNull();
  list.noteFocus("core");
  expect(list.stop()).toContain('item "core" was chosen 3 times without becoming done');
});

test("scrolls that load new elements or text do not trip the 3-choice focus stop", async () => {
  const SCROLL = { id: "scroll_down", kind: "scroll", label: "Scroll down", delta: 600 };
  const CORE = { id: "e_core", kind: "click", label: "8コア", node: 10 };
  let scrolls = 0;
  let selected = false;
  const browser: Actor = {
    observe: async () =>
      ({
        url: "u",
        title: "t",
        text: selected
          ? "8コア selected"
          : ["Filters", ...Array.from({ length: scrolls }, (_, i) => `Section ${i + 1}`)].join("\n"),
        w: 1280,
        h: 720,
        actions: scrolls >= 4 ? [CORE, SCROLL] : [SCROLL],
        marker: [scrolls, selected],
      }) as Page,
    fresh: async () => true,
    act: async (action: Page) => {
      if (action.kind === "scroll") scrolls += 1;
      else if (action.label === "8コア") selected = true;
    },
  };
  const policy = {
    name: "jev",
    calls: [],
    config: () => ({}),
    choose: async (page: Page) => {
      const target = (page.actions ?? []).find((a: { label: string }) => a.label === "8コア");
      if (target) return new Decision("CLICK", target);
      return new Decision("SCROLL_DOWN", SCROLL);
    },
  };
  const rec = recorder();
  const result = await runAgent(
    browser,
    policy,
    plan({ items: [item({ id: "core", what: "Select 8コア", done_when: "text:8コア selected" })] }),
    rec,
  );
  rec.close();
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(scrolls).toBe(4);
  expect(selected).toBe(true);
});

test("scrolls that load duplicate-labeled elements still do not trip the 3-choice focus stop", async () => {
  const SCROLL = { id: "scroll_down", kind: "scroll", label: "Scroll down", delta: 600 };
  let scrolls = 0;
  let selected = false;
  const browser: Actor = {
    observe: async () => {
      const extras = Array.from({ length: scrolls }, (_, i) => ({
        id: `dup_${i}`,
        kind: "fill",
        label: "価格設定",
        role: "textbox",
        node: 20 + i,
      }));
      return {
        url: "u",
        title: "t",
        text: selected ? "8コア selected" : "Filters",
        w: 1280,
        h: 720,
        actions: [
          ...extras,
          ...(scrolls >= 4 ? [{ id: "e_core", kind: "click", label: "8コア", node: 99 }] : []),
          SCROLL,
        ],
        marker: [scrolls, selected],
      } as Page;
    },
    fresh: async () => true,
    act: async (action: Page) => {
      if (action.kind === "scroll") scrolls += 1;
      else if (action.label === "8コア") selected = true;
    },
  };
  const policy = {
    name: "jev",
    calls: [],
    config: () => ({}),
    choose: async (page: Page) => {
      const target = (page.actions ?? []).find((a: { label: string }) => a.label === "8コア");
      if (target) return new Decision("CLICK", target);
      return new Decision("SCROLL_DOWN", SCROLL);
    },
  };
  const rec = recorder();
  const result = await runAgent(
    browser,
    policy,
    plan({ items: [item({ id: "core", what: "Select 8コア", done_when: "text:8コア selected" })] }),
    rec,
  );
  rec.close();
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(scrolls).toBe(4);
});

test("endless lazy-loading scrolls still stop at STEPS_WITHOUT_PROGRESS", async () => {
  const SCROLL = { id: "scroll_down", kind: "scroll", label: "Scroll down", delta: 600 };
  let scrolls = 0;
  const browser: Actor = {
    observe: async () =>
      ({
        url: "u",
        title: "t",
        text: `Loaded chunk ${scrolls}`,
        w: 1280,
        h: 720,
        actions: [SCROLL],
        marker: scrolls,
      }) as Page,
    fresh: async () => true,
    act: async () => {
      scrolls += 1;
    },
  };
  const policy = {
    name: "jev",
    calls: [],
    config: () => ({}),
    choose: async () => new Decision("SCROLL_DOWN", SCROLL),
  };
  const rec = recorder();
  const result = await runAgent(
    browser,
    policy,
    plan({ items: [item({ id: "core", what: "Select 8コア", done_when: "text:8コア selected" })] }),
    rec,
  );
  rec.close();
  expect(result.outcome).toBe("STUCK");
  expect(result.detail).toContain("8 steps without a checklist item becoming done");
  expect(scrolls).toBe(8);
});

test("scrolls that change only the marker without new elements or text still stop after 3 choices", async () => {
  const SCROLL = { id: "scroll_down", kind: "scroll", label: "Scroll down", delta: 600 };
  let scrolls = 0;
  const browser: Actor = {
    observe: async () =>
      ({
        url: "u",
        title: "t",
        text: "Same filters",
        w: 1280,
        h: 720,
        actions: [SCROLL],
        marker: scrolls,
      }) as Page,
    fresh: async () => true,
    act: async () => {
      scrolls += 1;
    },
  };
  const policy = {
    name: "jev",
    calls: [],
    config: () => ({}),
    choose: async () => new Decision("SCROLL_DOWN", SCROLL),
  };
  const rec = recorder();
  const result = await runAgent(
    browser,
    policy,
    plan({ items: [item({ id: "core", what: "Select 8コア", done_when: "text:8コア selected" })] }),
    rec,
  );
  rec.close();
  expect(result.outcome).toBe("STUCK");
  expect(result.detail).toContain('item "core" was chosen 3 times without becoming done');
  expect(scrolls).toBe(3);
});

test("a scan item without a criterion is accepted and looks for what it says", () => {
  const scanOf = (what: string): Item => ({ id: "s", what, done_when: "all seen", kind: "collect" });
  expect(validateItems([scanOf("every plan")])).toEqual([]);
  expect(criterionOf(scanOf("every plan"))).toBe("every plan");
  expect(criterionOf({ ...scanOf("every plan"), kind_args: { criterion: "cheap plans" } })).toBe("cheap plans");
  // Another thing to look for means reading the list again.
  expect(carriedDone(["s"], [scanOf("every plan")], [scanOf("every plan")])).toEqual(["s"]);
  expect(carriedDone(["s"], [scanOf("every plan")], [scanOf("cheap plans")])).toEqual([]);
});
