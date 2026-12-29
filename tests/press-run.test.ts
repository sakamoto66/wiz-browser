/** Unit tests for pressing a counted control the asked number of times (`press-run.ts`). */

import { describe, expect, test } from "vitest";
import type { Attempt } from "../src/agent/attempt.ts";
import type { ExecuteChoice } from "../src/agent/execute.ts";
import { stopReason } from "../src/agent/guards.ts";
import { Budget, STUCK } from "../src/agent/outcomes.ts";
import { pressAsAsked } from "../src/agent/press-run.ts";
import { AgentState } from "../src/agent/state.ts";
import type { Action, HistoryEntry, Page } from "../src/core/types.ts";

const add: Action = { id: "add", kind: "click", node: 1, label: "Add guest" };
const choice: ExecuteChoice = { operation: "CLICK", action: add };

/** Presses on a page whose screen changes as `changes` says, and whose actions after each press are `after`. */
async function pressed(asked: number, changes: boolean[], after: Action[] = [add], budget = new Budget()) {
  const state = new AgentState();
  const history: HistoryEntry[] = [];
  const page = (actions: Action[], text: string): Page => ({ url: "u", title: "t", text, actions, marker: text });
  const run = {
    number: 1,
    history,
    page: page([add], "start"),
    plan: { goal: `Add ${asked} guests.` },
    policy: { scoreNoul: async () => new Map([[`times_${asked}`, 0.9]]) },
    throwIfAborted: () => {},
  } as unknown as Attempt;
  const by: string[] = [];
  const press = async (c: ExecuteChoice, sig: string, decidedBy: string) => {
    const changed = changes[by.length] ?? false;
    by.push(decidedBy);
    const before = run.page;
    const next = page(after, changed ? `changed ${by.length}` : String(before.marker));
    history.push({ kind: c.action.kind, action: c.action.label, attempt: 1, page_changed: changed });
    state.noteStepDiff("u", sig, "click", { pageChanged: changed, newlyAppearedSigs: [] });
    return { page: next, before, progressed: changed };
  };
  const result = await pressAsAsked(run, state, budget, choice, "click:Add guest", press);
  return { by, history, result, state };
}

describe("pressAsAsked", () => {
  test("presses the asked number of times without asking Jev in between", async () => {
    const { by, history, result } = await pressed(3, [true, false, false]);
    expect(by).toHaveLength(3);
    expect(by.slice(1)).toEqual(["counted_press", "counted_press"]);
    expect(result.before.text).toBe("start");
    // The control visibly worked, so the presses that left the screen as it was do not stop the run.
    expect(history.every((h) => h.counted)).toBe(true);
    expect(stopReason(history, result.page, 1, new Budget(), 0)).toBeNull();
  });

  test("hands back to Jev as soon as something new appears", async () => {
    const dialog: Action = { id: "no", kind: "click", node: 2, label: "No thanks" };
    const { by } = await pressed(4, [true], [add, dialog]);
    expect(by).toHaveLength(1);
  });

  test("hands back when the control is gone or the action budget is used up", async () => {
    expect((await pressed(3, [true], [])).by).toHaveLength(1);
    expect((await pressed(5, [true, true], [add], new Budget(2))).by).toHaveLength(2);
  });

  test("still stops the run for a control that never changed anything", async () => {
    const { by, history, result } = await pressed(3, [false, false, false]);
    expect(by).toHaveLength(3);
    expect(stopReason(history, result.page, 1, new Budget(), 0)?.[0]).toBe(STUCK);
  });
});
