/** `done_when` with several expectations: all must hold. No Chrome. */

import { expect, test } from "vitest";
import { Checklist } from "../src/agent/checklist.ts";
import { evaluateAll, parseConditions } from "../src/check/index.ts";
import type { Item, Page, Plan } from "../src/core/types.ts";

const page = (guests: string) =>
  ({
    url: "u",
    title: "t",
    text: "Salt and pepper; more",
    actions: [
      { id: "a", kind: "fill", node: 1, role: "textbox", label: "Nights", value: "2" },
      { id: "b", kind: "fill", node: 2, role: "textbox", label: "Guests", value: guests },
    ],
  }) as unknown as Page;

test.each([";", "；", " and ", " AND ", " && "])("expectations joined by %j must all pass", (join) => {
  const conditions = parseConditions(`field:Nights=2${join}field: Guests = 3`);
  expect(conditions.map((one) => one.kind)).toEqual(["field", "field"]);
  expect(evaluateAll(page("3"), conditions).verdict).toBe("PASS");
  expect(evaluateAll(page("1"), conditions).verdict).toBe("FAIL");
});

test("a separator inside a text is part of the text", () => {
  expect(parseConditions("text:Salt and pepper; more")).toHaveLength(1);
});

test("a part that is not an expectation leaves the whole to Jev", () => {
  expect(() => parseConditions("field: Digest; checked: Digest=true")).toThrow();
});

test("a checklist item with joined expectations is judged by code", () => {
  const item: Item = { id: "s", what: "w", done_when: "field:Nights=2; field:Guests=3" };
  const checklist = new Checklist({ goal: "g", values: [], items: [item] } as Plan);
  expect(checklist.askDone(null)).toEqual([]);
  checklist.evaluate(page("3"));
  expect(checklist.allDone()).toBe(true);
});
