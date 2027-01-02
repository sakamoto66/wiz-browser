/**
 * Press-safety stage 1: ways a second send got through, and records that were lost
 * (docs/design/press-safety.md sections 1, 4, 5). No browser, no model.
 */

import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Attempt } from "../src/agent/attempt.ts";
import { ESCALATE } from "../src/agent/outcomes.ts";
import { compareControlRef, controlRefOf, inputsHashOf, PressGate, PressLedger } from "../src/agent/press-gate.ts";
import { type Action, type Page, type Plan, StalePage } from "../src/core/types.ts";
import { drilldownLoadMore } from "../src/scans/drilldown/more.ts";
import { closeOpenSessionsForShutdown, executeSession } from "../src/service/session.ts";
import { savePressUpgrade } from "../src/service/session-use.ts";
import * as session from "../src/storage/session.ts";
import { isolate } from "./jev.ts";

const URL_ = "https://example.test/form";
const page = (actions: Action[], extra: Partial<Page> = {}): Page => ({
  url: URL_,
  title: "Form",
  text: "Form",
  page_key: [1, URL_],
  actions,
  ...extra,
});

const send: Action = { id: "s", kind: "click", role: "button", label: "Send", node: 31, form: "#1" };
const name: Action = { id: "a", kind: "fill", role: "textbox", label: "Name", node: 32, form: "#1", value: "Kit" };
const code: Action = { id: "b", kind: "fill", role: "textbox", label: "Code", node: 33, form: "#1", value: "A1" };

function fakeRun(plan: Plan, opts: { approve?: boolean; abort?: boolean } = {}) {
  const asked: unknown[] = [];
  const run = {
    number: 1,
    plan,
    policy: {
      name: "stand-in",
      scoreNoul: async (state: unknown) => {
        asked.push(state);
        return new Map([["commit_ok", opts.approve ? 1 : 0]]);
      },
    },
    browser: { mintPressToken: () => ({}) },
    recorder: { event: () => {} },
    throwIfAborted: () => {
      if (opts.abort) throw new Error("aborted");
    },
    flushCalls: () => {},
  } as unknown as Attempt;
  return { run, asked };
}

/** A ledger that already sent `action` on `seen` once, leaving the page as it was. */
function sent(action: Action, seen: Page, kind: "sent" | "upload" = "sent", valueHash?: string) {
  const plan: Plan = { goal: "Send it.", values: [] };
  const ledger = new PressLedger(plan);
  ledger.beginCall();
  const ref = controlRefOf(action, seen);
  const entry = ledger.recordPending({
    ref,
    url: URL_,
    goalHash: ledger.goalHash,
    call: ledger.call,
    attempt: 1,
    effect: "commit",
    inputsHash: inputsHashOf(seen, ref),
    ...(kind === "upload" ? { valueHash } : {}),
  });
  ledger.markSent(entry.seq, false);
  return { ledger, plan };
}

describe("the same inputs stay the same inputs", () => {
  test("a scroll that reorders the observed fields does not read as new inputs", async () => {
    const { ledger, plan } = sent(send, page([name, send, code]));
    const { run } = fakeRun(plan);
    const gate = new PressGate({ ledger, save: () => true });
    await expect(gate.beforePress(run, send, page([code, send, name]), null)).rejects.toMatchObject({
      outcome: ESCALATE,
    });
  });

  test("a field missing from the observation is unknown, so it is confirmed", async () => {
    const { ledger, plan } = sent(send, page([name, code, send]));
    const { run, asked } = fakeRun(plan);
    const gate = new PressGate({ ledger, save: () => true });
    await expect(gate.beforePress(run, send, page([code, send]), null)).rejects.toMatchObject({ outcome: ESCALATE });
    expect(asked).toHaveLength(1);
  });

  test("a capped observation cannot tell the inputs", () => {
    const capped = page([name, code, send], { omitted_beyond: 3 } as Partial<Page>);
    expect(inputsHashOf(capped, controlRefOf(send, capped))).toBeNull();
  });

  test("another frame's form with the same id is not part of the inputs", () => {
    const framed: Action = { ...name, node: 1_000_005, frame: 1, value: "x" };
    const keys = { frame_keys: { "1": [2, "https://other.test/inner"] } } as Partial<Page>;
    const before = page([name, send, framed], keys);
    const after = page([name, send, { ...framed, value: "y" }], keys);
    const ref = controlRefOf(send, before);
    expect(inputsHashOf(after, ref)).toBe(inputsHashOf(before, ref));
  });
});

describe("the same button stays the same button", () => {
  const load = (no: number, actions: Action[]) => page(actions, { page_key: [no, URL_] });

  test("a positional form id shifted by a form added above is not a different control", () => {
    const first = load(1, [send]);
    const moved = { ...send, form: "#2", node: 40 };
    const second = load(2, [moved]);
    expect(compareControlRef(controlRefOf(send, first), controlRefOf(moved, second), second.actions)).toBe("unknown");
  });

  test("two positional forms present together stay different", () => {
    const other = { ...send, form: "#2", node: 40 };
    const both = load(1, [send, other]);
    expect(compareControlRef(controlRefOf(send, both), controlRefOf(other, both), both.actions)).toBe("different");
  });

  test("the row's button stays a prior once the sibling row that kept its digits is gone", () => {
    const row = (no: number, node: number): Action => ({
      id: `r${node}`,
      kind: "click",
      role: "button",
      label: "Send",
      node,
      row_heading: `Order ${no}`,
    });
    const both = load(1, [row(1001, 5), row(1002, 6)]);
    const alone = load(2, [row(1001, 9)]);
    const recorded = controlRefOf(row(1001, 5), both);
    const now = controlRefOf(row(1001, 9), alone);
    expect(compareControlRef(recorded, now, alone.actions)).not.toBe("different");
  });

  test("an asked press count follows the control when its identity turns unknown", () => {
    const before = load(1, [{ ...send, form: "#1" }]);
    const moved = { ...send, form: "#2", node: 40 };
    const after = load(2, [moved]);
    const ledger = new PressLedger({ goal: "Press Send 2 times.", values: [] });
    const oldRef = controlRefOf(send, before);
    ledger.registerAsked(oldRef, URL_, ledger.goalHash, 2);
    for (let i = 0; i < 2; i++)
      ledger.recordPending({
        ref: oldRef,
        url: URL_,
        goalHash: ledger.goalHash,
        call: 1,
        attempt: 1,
        effect: "commit",
        inputsHash: null,
      });
    const newRef = controlRefOf(moved, after);
    ledger.registerAsked(newRef, URL_, ledger.goalHash, 2, after.actions as Action[]);
    expect(ledger.askedLeft(newRef, URL_, ledger.goalHash, after.actions as Action[])).toBe(0);
  });
});

describe("gate rules", () => {
  test("restart with a note lets an unchanged upload be confirmed and sent again", async () => {
    const file: Action = { id: "u", kind: "upload", label: "CV", node: 50, form: "#1" };
    const seen = page([name, file]);
    const first = sent(file, seen, "upload");
    const { run } = fakeRun(first.plan, { approve: true });
    const plain = new PressGate({ ledger: first.ledger, save: () => true });
    const ticket = await plain.beforePress(run, file, seen, "/tmp/cv.txt");
    first.ledger.markSent(ticket.seq, false);
    first.ledger.upgradeToCommit(ticket.seq);
    const again = new PressGate({ ledger: first.ledger, save: () => true });
    await expect(again.beforePress(run, file, seen, "/tmp/cv.txt")).rejects.toMatchObject({ outcome: ESCALATE });
    const retry = new PressGate({ ledger: first.ledger, save: () => true, restart: true, note: "send it again" });
    await expect(retry.beforePress(run, file, seen, "/tmp/cv.txt")).resolves.toMatchObject({ effect: "commit" });
  });

  test("an abort after the pending record is saved leaves not_sent, not an unknown press", async () => {
    const plan: Plan = { goal: "Send it.", values: [] };
    const ledger = new PressLedger(plan);
    const saved: string[] = [];
    const gate = new PressGate({
      ledger,
      save: () => {
        saved.push(ledger.entries[0]?.state ?? "");
        return true;
      },
    });
    const { run } = fakeRun(plan, { abort: true });
    await expect(gate.beforePress(run, send, page([send]), null)).rejects.toThrow("aborted");
    expect(ledger.entries[0].state).toBe("not_sent");
    expect(saved.at(-1)).toBe("not_sent");
  });
});

describe("kept sessions and late saves", () => {
  let cleanup: () => Promise<void>;
  beforeEach(() => {
    ({ cleanup } = isolate());
  });
  afterEach(async () => {
    await cleanup();
  });

  const entry = (effect: "view" | "commit") => ({
    seq: 1,
    ref: controlRefOf(send, page([send])),
    url: URL_,
    goalHash: "g",
    call: 1,
    attempt: 1,
    effect,
    inputsHash: null,
    state: "sent" as const,
    changed: false,
  });

  function keptSession(): string {
    const sid = `mcp-${spawnSync(process.execPath, ["-e", ""]).pid}-dead`;
    session.save(
      {
        state_version: 2,
        press_kept: true,
        press_ledger: { v: 1, nextSeq: 2, call: 1, entries: [entry("commit")], counts: [] },
      } as unknown as session.State,
      sid,
    );
    return sid;
  }

  test("another server's shutdown cleanup leaves a kept session alone", async () => {
    const sid = keptSession();
    await closeOpenSessionsForShutdown();
    expect(session.load(sid)?.press_kept).toBe(true);
  });

  test("the host's close reports the kept presses before discarding them", async () => {
    const sid = keptSession();
    const res = await executeSession({ action: "close", session: sid });
    expect(res.presses).toMatchObject([{ label: "Send", state: "sent" }]);
    expect(session.load(sid)).toBeNull();
  });

  test("no operation runs on a kept session", async () => {
    const sid = keptSession();
    await expect(executeSession({ action: "diagnostics", what: "console", session: sid })).rejects.toThrow(/kept/);
  });

  test("a request seen after the call ended upgrades the saved record without rewriting the session", () => {
    const sid = "late";
    const ledger = { v: 1, nextSeq: 2, call: 1, entries: [entry("view")], counts: [] };
    session.save(
      { state_version: 2, plan: { goal: "newer", values: [], press_ledger: ledger } } as unknown as session.State,
      sid,
    );
    savePressUpgrade(sid, 1);
    const after = session.load(sid);
    expect(after?.plan.goal).toBe("newer");
    expect(after?.plan.press_ledger?.entries[0].effect).toBe("commit");
  });
});

describe("positional form ids", () => {
  const load = (no: number, actions: Action[]) => page(actions, { page_key: [no, URL_] });
  const button = (form: string, node: number, label = "Send"): Action => ({ ...send, form, node, label });
  const compare = (a: Action, before: Page, b: Action, after: Page) =>
    compareControlRef(controlRefOf(a, before), controlRefOf(b, after), after.actions as Action[]);

  test("another form taking the recorded number on a new load does not make the sent button different", () => {
    const first = load(1, [button("#1", 1), button("#2", 2), button("#3", 3)]);
    const moved = button("#1", 12);
    const second = load(2, [moved, button("#2", 13)]);
    expect(compare(button("#2", 2), first, moved, second)).toBe("unknown");
  });

  test("the next form's button is another control while the pressed one is still on the page", () => {
    const first = load(1, [button("#1", 1, "Add"), button("#2", 2, "Add")]);
    const now = load(1, [button("#1", 1, "Added"), button("#2", 2, "Add")]);
    expect(compare(button("#1", 1, "Add"), first, button("#2", 2, "Add"), now)).toBe("different");
  });

  test("per-row forms stay different by their rows after a reload", () => {
    const row = (form: string, node: number, name: string): Action => ({
      ...button(form, node, "Delete"),
      row_heading: name,
    });
    const first = load(1, [row("#1", 1, "Alice"), row("#2", 2, "Bob")]);
    const second = load(2, [row("#1", 11, "Alice"), row("#2", 12, "Bob")]);
    expect(compare(row("#1", 1, "Alice"), first, row("#2", 12, "Bob"), second)).toBe("different");
  });
});

test("a load-more press the freshness check refused is recorded as not sent", async () => {
  const more: Action = { id: "m", kind: "click", role: "button", label: "More", node: 60 };
  const settled: string[] = [];
  const load = drilldownLoadMore(
    {
      fresh: async () => true,
      act: async () => {
        throw new StalePage("moved");
      },
    } as unknown as Parameters<typeof drilldownLoadMore>[0],
    { scoreNoul: async () => new Map([["1", 1]]) } as unknown as Parameters<typeof drilldownLoadMore>[1],
    { goal: "Read all.", values: [] },
    "More",
    { event: () => {}, flushCalls: () => {} } as unknown as Parameters<typeof drilldownLoadMore>[4],
    1,
    null,
    {
      before: async () => ({ seq: 1 }),
      after: () => settled.push("sent"),
      fail: () => settled.push("not_sent"),
      unknown: () => settled.push("unknown"),
    },
  );
  await expect(load(page([more]))).rejects.toThrow("moved");
  expect(settled).toEqual(["not_sent"]);
});
