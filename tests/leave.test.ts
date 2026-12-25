/** When a field is left before a press, and what a reverted value does. No Chrome. */

import { expect, test, vi } from "vitest";
import { fieldReverted } from "../src/agent/flow/leave.ts";
import { Decision } from "../src/core/types.ts";

type Loop = Parameters<typeof fieldReverted>[0];

function world(reverted: unknown, last = "fill") {
  const evaluate = vi.fn(async () => reverted);
  const history: Record<string, unknown>[] = [{ kind: last, attempt: 1 }];
  const run = {
    number: 1,
    page: { url: "u" },
    history,
    tacticalHints: [] as string[],
    recorder: { event: vi.fn() },
    browser: { evaluate, observe: async () => ({ url: "u", observed: true }) },
    onChange: () => {},
  };
  return { loop: { run, options: {} } as unknown as Loop, run, evaluate };
}

const press = (role = "button") => new Decision("CLICK", { kind: "click", role, label: "Place order", node: 1 });

test("drops the press and tells Jev when the field put its value back", async () => {
  const { loop, run } = world({ label: "Quantity", typed: "3", shown: "1" });
  expect(await fieldReverted(loop, press())).toBe(true);
  expect(run.tacticalHints[0]).toContain("shows 1 once left, not 3");
  expect(run.history.at(-1)).toMatchObject({ operation: "FIELD_REVERTED" });
});

test("presses as chosen when the value stays, and looks only at a button right after typing", async () => {
  expect(await fieldReverted(world(null).loop, press())).toBe(false);
  const link = world({});
  expect(await fieldReverted(link.loop, press("link"))).toBe(false);
  expect(link.evaluate).not.toHaveBeenCalled();
  const clicked = world({}, "click");
  expect(await fieldReverted(clicked.loop, press())).toBe(false);
  expect(clicked.evaluate).not.toHaveBeenCalled();
});
