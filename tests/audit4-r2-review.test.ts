/** Regressions found while reviewing the second round of the fourth audit. No browser, no models. */

import { join } from "node:path";
import { expect, test } from "vitest";
import { sentBeforeStop } from "../src/agent/guards.ts";
import { runAgent } from "../src/agent/loop.ts";
import { withWholeText } from "../src/check/late.ts";
import { Recorder } from "../src/core/metrics.ts";
import { type Action, type HistoryEntry, type Page, type Plan, StalePage } from "../src/core/types.ts";
import { tmpPath } from "./helpers.ts";

// biome-ignore lint/suspicious/noExplicitAny: the fakes give only the parts each case reads.
type Any = any;
const pageOf = (page: object): Page =>
  ({
    title: "T",
    text: "",
    url: "https://a.test/",
    w: 1280,
    h: 720,
    scroll: { y: 0, height: 720 },
    tabs: { count: 1, current: 1 },
    marker: JSON.stringify(page),
    actions: [],
    ...page,
  }) as Any;
const noJev: Any = {
  name: "fake",
  calls: [],
  config: () => ({}),
  perceive: async () => {
    throw new Error("Jev was asked");
  },
};
const run = (browser: object, plan: object, options: object = {}) =>
  runAgent(
    { fresh: async () => true, ...browser } as Any,
    noJev,
    { goal: "g", values: [], attempt: 1, ...plan } as unknown as Plan,
    new Recorder(join(tmpPath(), "run.jsonl")),
    undefined,
    options,
  );

const SEEN = { what: "Seen", action: "checkpoint", expect: ["text:Hello"] };
test.each([
  ["when", { steps: [{ what: "Go", action: "goto", value: "https://a.test/", when: ["number:Stock>0"] }, SEEN] }],
  ["branch", { steps: [{ what: "Pick", action: "branch", when: ["number:Stock>0"] }, SEEN] }],
  ["stop_if", { steps: [SEEN], stop_if: [{ when: ["number:Stock<1"], on_inconclusive: "stop" }] }],
])("a %s condition that was inconclusive once does not stay unverified after it is judged", async (_name, plan) => {
  const checkItems: Any[] = [];
  const history: HistoryEntry[] = [];
  let text = "Hello";
  const browser = { observe: async () => pageOf({ text }), act: async () => {}, goto: async () => {} };
  expect((await run(browser, plan, { checkItems, history })).outcome).toBe("CHECK_INCONCLUSIVE");
  expect(checkItems.map((item) => item.verdict)).toEqual(["INCONCLUSIVE"]);
  text = "Hello\nStock: 3";
  const second = await run(browser, plan, { checkItems, history, resumed: true });
  expect(second.outcome).toBe("GOAL_REPORTED");
  expect(second.check_items).toMatchObject([{ check: "text:Hello", verdict: "PASS" }]);
});

test("a value is typed again when the page could not be read after leaving its field", async () => {
  const field = (value: string): Any => ({ kind: "fill", role: "textbox", node: 1, label: "Name", value });
  let value = "";
  let reads = 0;
  const typed: string[] = [];
  const browser = {
    observe: async () => {
      reads += 1;
      // 1: start, 2: after typing, 3: after the field is left. The page puts the old value back once.
      if (reads === 3) {
        value = "";
        throw new StalePage("Page did not settle");
      }
      return pageOf({ actions: [field(value)] });
    },
    act: async (action: Action, _page: Page, text: string) => {
      typed.push(`${action.kind} ${text}`);
      value = text;
    },
  };
  const steps = [
    { what: "Name", action: "fill", target: "Name", value: "Ann" },
    { what: "Kept", action: "checkpoint", expect: ["field:Name=Ann"] },
  ];
  expect((await run(browser, { steps })).outcome).toBe("GOAL_REPORTED");
  expect(typed).toEqual(["fill Ann", "fill Ann"]);
});

test("a guard that was not reached because the last press added something does not count as a stop", () => {
  const next = {
    attempt: 1,
    kind: "click",
    operation: "CLICK",
    action: "More",
    page_changed: true,
    sent_request: true,
    confidence: 0.4,
  } as unknown as HistoryEntry;
  const added = { attempt: 1, kind: "recovery", operation: "OFFSCREEN_UPDATE", action: "Row", page_changed: true };
  const history = [next, next, next, next, next];
  const page = pageOf({});
  expect(sentBeforeStop(history, page, 1)).toHaveLength(5);
  expect(sentBeforeStop([...history, added as unknown as HistoryEntry], page, 1)).toEqual([]);
});

test("the text beyond the view does not replace what the page was read whole for", () => {
  const page = pageOf({
    scroll: { y: 0, height: 9000 },
    read: { text: "past the region limit" },
    region_texts: { page: "row" },
  });
  expect(withWholeText(page).read?.text).toBe("past the region limit\nrow");
});
