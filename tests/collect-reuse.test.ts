/** A second collect over an untouched page judges the kept rows; anything else reads the list again. No Chrome. */

import { join } from "node:path";
import { expect, test } from "vitest";
import { Recorder } from "../src/core/metrics.ts";
import type { Item, Page, Plan, Policy } from "../src/core/types.ts";
import { runChecklistScan } from "../src/service/do-scan.ts";
import type * as session from "../src/storage/session.ts";
import { tmpPath } from "./helpers.ts";

const ROWS = ["a 1", "b 2", "c 3"];

function world() {
  let scans = 0;
  const page = () => ({ url: "u", w: 800, h: 600, scroll: { y: 0, h: 600, height: 600 }, actions: [] }) as Page;
  const driver = {
    observe: async () => page(),
    act: async () => page(),
    rows: async () => ROWS,
    rowsAhead: async () => {
      scans += 1;
      return { rows: ROWS, reach: 600 };
    },
    listEnd: async () => null,
    contexts: async () => ({}),
  };
  const policy = {
    calls: [],
    more: async () => "none",
    collect: async (_page: Page, _plan: Plan, criterion: string, rows: { key: string; text: string }[]) =>
      new Set(rows.filter((row) => row.text.startsWith(criterion)).map((row) => row.key)),
  } as unknown as Policy;
  const state = { plan: { goal: "g", values: [], attempt: 1 }, history: [], page: page() } as unknown as session.State;
  const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
  const collect = (criterion: string, more?: string) => {
    const item = { id: criterion, kind: "collect", what: "w", done_when: "d", kind_args: { criterion, more } };
    return runChecklistScan(state, driver as never, policy, recorder, item as Item);
  };
  return { state, collect, scans: () => scans };
}

test("another condition is judged on the kept rows", async () => {
  const { state, collect, scans } = world();
  await collect("a", "press more");
  await collect("b", "press more");
  expect(scans()).toBe(1);
  expect(state.plan.collected).toMatchObject({ criterion: "b", items: ["b 2"], seen: 3, rounds: 0 });
});

test.each([
  ["the same condition", "a", undefined, false],
  ["a control for more that the first scan did not name", "b", "press more", false],
  ["a control for more worded otherwise", "b", "press next", false, "press more"],
  ["an action since the scan", "b", undefined, true],
])("%s reads the list again", async (_name, criterion, more, acted, first?: string) => {
  const { state, collect, scans } = world();
  await collect("a", first);
  if (acted) state.history.push({} as never);
  await collect(criterion, more);
  expect(scans()).toBe(2);
});
