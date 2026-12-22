/** The checklist's deterministic and Jev item verdicts gate completion before the host sees DONE. */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { type Actor, runAgent } from "../src/agent/index.ts";
import { Recorder } from "../src/core/metrics.ts";
import { Decision, type Page, type Plan } from "../src/core/types.ts";
import { tmpPath } from "./helpers.ts";

const INC = { id: "i", kind: "click", label: "Increase quantity", node: 2 };
const ORDER = { id: "c", kind: "click", label: "Place order", node: 3 };

function world(quantity = "2", text = "Notebook") {
  let shown = quantity;
  let pageText = text;
  const acts: string[] = [];
  const browser: Actor = {
    observe: async () =>
      ({
        url: "u",
        title: "t",
        text: pageText,
        actions: [{ id: "f", kind: "fill", label: "Quantity", node: 1, role: "spinbutton", value: shown }, INC, ORDER],
        marker: acts.length,
      }) as Page,
    fresh: async () => true,
    act: async (action: Page) => {
      acts.push(action.label);
      if (action.label === "Increase quantity") shown = String(Number(shown) + 1);
      if (action.label === "Place order") pageText = "Order placed";
    },
  };
  return { browser, acts, shown: () => shown };
}

function recorder() {
  const rec = new Recorder(join(tmpPath(), "run.jsonl"));
  return {
    rec,
    events: () =>
      readFileSync(rec.path, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((entry) => entry.type === "self_verify"),
  };
}

const plan = (over: Partial<Plan>): Plan => ({ goal: "g", values: [], ...over });
const item = (done_when: string) => ({ id: "goal", what: "Complete the requested order", done_when });

test("a numeric mismatch rejects DONE even when the checklist item is already visibly done", async () => {
  const { browser, acts } = world("2", "Order placed");
  let chooses = 0;
  const policy = {
    name: "jev",
    calls: [],
    config: () => ({}),
    choose: async () => {
      chooses++;
      return chooses === 1 ? new Decision("DONE") : new Decision("CLICK", INC);
    },
  };
  const { rec, events } = recorder();
  const result = await runAgent(
    browser,
    policy,
    plan({ items: [item("text:Order placed")], values: [{ label: "Quantity", value: "3" }] }),
    rec,
  );
  rec.close();
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(acts).toEqual(["Increase quantity"]);
  expect(chooses).toBe(2);
  expect(events()).toEqual([expect.objectContaining({ met: 1, unmet: 1, unknown: 0, items_unmet: 0 })]);
});

test("a failing deterministic item predicate rejects DONE until it passes", async () => {
  const { browser, acts } = world("2");
  let chooses = 0;
  const policy = {
    name: "jev",
    calls: [],
    config: () => ({}),
    choose: async () => {
      chooses++;
      return chooses === 1 ? new Decision("DONE") : new Decision("CLICK", INC);
    },
  };
  const rec = recorder().rec;
  const result = await runAgent(browser, policy, plan({ items: [item("field:Quantity=3")] }), rec);
  rec.close();
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(acts).toEqual(["Increase quantity"]);
  expect(chooses).toBe(2);
});

test("an unknown checklist predicate cannot report completion and stops after the retry cap", async () => {
  const { browser, acts } = world("2");
  let chooses = 0;
  const policy = {
    name: "scripted",
    calls: [],
    config: () => ({}),
    choose: async () => {
      chooses++;
      return new Decision("DONE");
    },
  };
  const { rec, events } = recorder();
  const result = await runAgent(browser, policy, plan({ items: [item("field:Missing=3")] }), rec);
  rec.close();
  expect(result.outcome).toBe("STUCK");
  expect(result.detail).toContain("not yet verified");
  expect(chooses).toBe(3);
  expect(acts).toEqual([]);
  expect(events()[0]).toMatchObject({ met: 0, unmet: 1, unknown: 1, items_unmet: 1 });
});

test("a failed text item predicate rejects DONE until the page shows it", async () => {
  const { browser, acts } = world("3", "Notebook");
  let chooses = 0;
  const policy = {
    name: "jev",
    calls: [],
    config: () => ({}),
    choose: async () => {
      chooses++;
      if (chooses === 1) return new Decision("DONE");
      if (chooses === 2) return new Decision("CLICK", ORDER);
      return new Decision("DONE");
    },
  };
  const rec = recorder().rec;
  const result = await runAgent(browser, policy, plan({ items: [item("text:Order placed")] }), rec);
  rec.close();
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(acts).toEqual(["Place order"]);
  expect(chooses).toBe(2);
});

test("the two-rejection cap hands repeatedly unverified completion back to the host", async () => {
  const { browser, acts } = world("2", "Order placed");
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
  const rec = recorder().rec;
  const result = await runAgent(
    browser,
    policy,
    plan({ items: [item("text:Order placed")], values: [{ label: "Quantity", value: "3" }] }),
    rec,
  );
  rec.close();
  expect(result.outcome).toBe("STUCK");
  expect(result.detail).toContain("corrections");
  expect(chooses).toBe(3);
  expect(acts).toEqual([]);
});
