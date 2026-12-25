/** When a field is left before a press, and what a reverted value does. No Chrome. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { fieldReverted } from "../src/agent/flow/leave.ts";
import { type Actor, runAgent } from "../src/agent/index.ts";
import { Recorder } from "../src/core/metrics.ts";
import { Decision, type ModelCall, type Page, type Plan } from "../src/core/types.ts";

type Loop = Parameters<typeof fieldReverted>[0];

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function world(reverted: unknown, last = "fill") {
  const evaluate = vi.fn(async () => reverted);
  const history: Record<string, unknown>[] = [{ kind: last, attempt: 1 }];
  const finish = vi.fn((outcome: string, detail: string | null) => ({ outcome, detail, page: run.page }));
  const run = {
    number: 1,
    page: { url: "u" },
    history,
    tacticalHints: [] as string[],
    recorder: { event: vi.fn() },
    browser: { evaluate, observe: async () => ({ url: "u", observed: true }) },
    onChange: () => {},
    finish,
  };
  return { loop: { run, options: {} } as unknown as Loop, run, evaluate, finish };
}

const press = (role = "button") => new Decision("CLICK", { kind: "click", role, label: "Place order", node: 1 });

test("drops the press and tells Jev when the field put its value back", async () => {
  const { loop, run } = world({ label: "Quantity", typed: "3", shown: "1" });
  expect(await fieldReverted(loop, press())).toBe("refused");
  expect(run.tacticalHints[0]).toContain("shows 1 once left, not 3");
  expect(run.history.at(-1)).toMatchObject({ operation: "FIELD_REVERTED" });
});

test("presses as chosen when the value stays, and looks only at a button right after typing", async () => {
  expect(await fieldReverted(world(null).loop, press())).toBeNull();
  const link = world({});
  expect(await fieldReverted(link.loop, press("link"))).toBeNull();
  expect(link.evaluate).not.toHaveBeenCalled();
  const clicked = world({}, "click");
  expect(await fieldReverted(clicked.loop, press())).toBeNull();
  expect(clicked.evaluate).not.toHaveBeenCalled();
});

test("caps long shown, typed, and label values before writing hints and history", async () => {
  const longLabel = "L".repeat(120);
  const longTyped = "T".repeat(120);
  const longShown = "S".repeat(120);
  const { loop, run } = world({ label: longLabel, typed: longTyped, shown: longShown });
  expect(await fieldReverted(loop, press())).toBe("refused");
  const hint = run.tacticalHints[0];
  expect(hint).toContain(`"${"L".repeat(80)}"`);
  expect(hint).toContain(`shows ${"S".repeat(80)} once left, not ${"T".repeat(80)}.`);
  expect(hint).not.toContain("L".repeat(81));
  expect(hint).not.toContain("S".repeat(81));
  expect(hint).not.toContain("T".repeat(81));
  expect(run.history.at(-1)).toMatchObject({ operation: "FIELD_REVERTED", action: hint });
  expect(run.recorder.event).toHaveBeenCalledWith("field_reverted", expect.objectContaining({ label: "L".repeat(80) }));
});

test("escalates after two FIELD_REVERTED refusals instead of looping forever", async () => {
  const { loop, run } = world({ label: "Quantity", typed: "3", shown: "1" });
  expect(await fieldReverted(loop, press())).toBe("refused");
  run.history.push({ kind: "fill", attempt: 1 });
  expect(await fieldReverted(loop, press())).toBe("refused");
  run.history.push({ kind: "fill", attempt: 1 });
  const escalated = await fieldReverted(loop, press());
  expect(escalated).toMatchObject({
    outcome: "ESCALATE",
    detail: '"Place order" was not pressed: "Quantity" did not keep the typed value: it shows 1 once left, not 3',
  });
  expect(run.tacticalHints).toHaveLength(2);
  expect(run.history.filter((entry) => entry.operation === "FIELD_REVERTED")).toHaveLength(2);
});

test("agent loop escalates on a page that always reverts the field without pressing the button", async () => {
  const order = { kind: "click", role: "button", label: "Place order", node: 2 };
  let value = "1";
  let version = 0;
  const acts: string[] = [];
  const field = () => ({ kind: "fill", role: "textbox", label: "Quantity", value, node: 1 });
  const browser: Actor = {
    observe: async (): Promise<Page> => ({ url: "u", marker: ++version, text: "", actions: [field(), order] }),
    fresh: async () => true,
    evaluate: async () => {
      value = "1";
      return { label: "Quantity", typed: "3", shown: "1" };
    },
    act: async (action: Page, _page: Page, text?: string | null) => {
      acts.push(`${action.kind}:${action.label}`);
      if (action.kind === "fill" && text != null) value = text;
    },
  };
  let turn = 0;
  const policy = {
    name: "jev",
    calls: [] as ModelCall[],
    config: () => ({}),
    choose: async () =>
      turn++ % 2 === 0 ? new Decision("TYPE_TEXT", field(), { text: "3" }) : new Decision("CLICK", order),
  };
  const dir = mkdtempSync(join(tmpdir(), "wiz-leave-"));
  dirs.push(dir);
  const recorder = new Recorder(join(dir, "run.jsonl"));
  const plan: Plan = { goal: "Order 3", values: [{ label: "Quantity", value: "3" }] };
  const result = await runAgent(browser, policy, plan, recorder);
  recorder.close();
  expect(result.outcome).toBe("ESCALATE");
  expect(result.detail).toContain('"Place order" was not pressed');
  expect(acts).toEqual(["fill:Quantity", "fill:Quantity", "fill:Quantity"]);
  expect(result.decisions).toBe(6);
});
