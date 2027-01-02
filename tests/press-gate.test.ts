/**
 * Press-safety stage 1 (docs/design/press-safety.md sections 1, 4, 5): ControlRef identity,
 * the PressLedger re-press table, and the PressGate save-before-press rule. No browser, no model:
 * a stand-in policy answers `commit_check`, and a fake run/browser stand in for the loop.
 */

import { describe, expect, test } from "vitest";
import type { Attempt } from "../src/agent/attempt.ts";
import { ESCALATE, UNCERTAIN } from "../src/agent/outcomes.ts";
import {
  compareControlRef,
  controlRefOf,
  GateRefused,
  inputsHashOf,
  PressGate,
  PressLedger,
  pressEffectOf,
} from "../src/agent/press-gate.ts";
import type { Action, Page, Plan } from "../src/core/types.ts";

const page: Page = {
  url: "https://example.test/items",
  title: "Items",
  text: "Items",
  page_key: [1720000000000, "https://example.test/items"],
  actions: [],
};

function deleteAction(row: string, node: number): Action {
  return {
    id: `e${node}`,
    kind: "click",
    role: "button",
    label: "Delete",
    node,
    context: row,
    row_heading: row,
    row_link: `/items/${row}`,
    change: "control",
  };
}

const moonwort = deleteAction("Moonwort tray", 11);
const bistort = deleteAction("Bistort tray", 12);
page.actions = [moonwort, bistort];

describe("ControlRef", () => {
  test("same-named controls in different rows are different refs", () => {
    const a = controlRefOf(moonwort, page);
    const b = controlRefOf(bistort, page);
    expect(a.scope).toContain("Moonwort");
    expect(b.scope).toContain("Bistort");
    expect(compareControlRef(a, b)).toBe("different");
    expect(compareControlRef(a, controlRefOf(moonwort, page))).toBe("same");
  });

  test("a scope present on one side only is unknown, not same or different", () => {
    const scoped = controlRefOf(moonwort, page);
    const bare = controlRefOf(
      { ...moonwort, node: 99, context: undefined, row_heading: undefined, row_link: undefined },
      page,
    );
    expect(compareControlRef(scoped, bare)).toBe("unknown");
  });

  test("effect mapping follows today's tiers, with upload counted as a commit", () => {
    expect(pressEffectOf({ kind: "click", label: "Save" })).toBe("commit");
    expect(pressEffectOf({ kind: "click", role: "checkbox", label: "Agree" })).toBe("local");
    expect(pressEffectOf({ kind: "fill", label: "Name" })).toBe("local");
    expect(pressEffectOf({ kind: "click", role: "link", label: "Home" })).toBe("view");
    expect(pressEffectOf({ kind: "upload", label: "CV" })).toBe("commit");
  });
});

interface FakeRun {
  run: Attempt;
  commitStates: Record<string, unknown>[];
  minted: number;
}

function fakeRun(opts: { approve?: boolean; attempt?: number; plan?: Plan; noScoreNoul?: boolean } = {}): FakeRun {
  const commitStates: Record<string, unknown>[] = [];
  let minted = 0;
  const plan: Plan = opts.plan ?? { goal: "Delete the Moonwort tray.", values: [] };
  const run = {
    number: opts.attempt ?? 1,
    plan,
    page,
    policy: {
      name: "stand-in",
      ...(opts.noScoreNoul
        ? {}
        : {
            scoreNoul: async (state: Record<string, unknown>) => {
              commitStates.push(state);
              return new Map([["commit_ok", opts.approve === false ? 0 : 1]]);
            },
          }),
    },
    browser: {
      mintPressToken: () => {
        minted += 1;
        return { token: minted };
      },
    },
    recorder: { event: () => {} },
    throwIfAborted: () => {},
    finish: (outcome: string, detail: string | null) => ({ outcome, detail }),
    flushCalls: () => {},
  } as unknown as Attempt;
  return {
    run,
    commitStates,
    get minted() {
      return minted;
    },
  } as FakeRun;
}

/** A ledger holding one already-sent Delete press of `action` in this attempt. */
function ledgerWithSent(
  action: Action,
  over: { changed?: boolean | null; attempt?: number } = {},
): {
  ledger: PressLedger;
  plan: Plan;
} {
  const plan: Plan = { goal: "Delete the Moonwort tray.", values: [] };
  const ledger = new PressLedger(plan);
  ledger.beginCall();
  const entry = ledger.recordPending({
    ref: controlRefOf(action, page),
    url: String(page.url),
    goalHash: ledger.goalHash,
    call: ledger.call,
    attempt: over.attempt ?? 1,
    effect: "commit",
    inputsHash: null,
  });
  ledger.markSent(entry.seq, over.changed ?? false);
  return { ledger, plan };
}

describe("PressGate re-press table", () => {
  test("sent, page unchanged, inputs unknown: commit_check decides, and a denial presses nothing", async () => {
    const { ledger, plan } = ledgerWithSent(moonwort);
    const { run, commitStates, minted } = fakeRun({ approve: false, plan });
    const gate = new PressGate({ ledger, save: () => true });
    await expect(gate.beforePress(run, moonwort, page, null, {})).rejects.toMatchObject({
      name: "GateRefused",
      outcome: ESCALATE,
    });
    expect(commitStates).toHaveLength(1);
    expect(commitStates[0].prior_press).toMatchObject({ state: "sent" });
    expect(minted).toBe(0);
    expect(ledger.entries).toHaveLength(1); // nothing new recorded for a press that did not happen
  });

  test("sent, page unchanged, inputs unknown: an approval presses", async () => {
    const { ledger, plan } = ledgerWithSent(moonwort);
    const { run } = fakeRun({ plan });
    const gate = new PressGate({ ledger, save: () => true });
    const ticket = await gate.beforePress(run, moonwort, page, null, {});
    expect(ticket.seq).toBeGreaterThan(0);
    expect(ledger.entries).toHaveLength(2);
    expect(ledger.entries[1].state).toBe("pending");
  });

  test("unknown result in the same attempt refuses uncertain without asking", async () => {
    const { ledger, plan } = ledgerWithSent(moonwort);
    ledger.markUnknown(ledger.entries[0].seq);
    const { run, commitStates } = fakeRun({ plan });
    const gate = new PressGate({ ledger, save: () => true });
    await expect(gate.beforePress(run, moonwort, page, null, {})).rejects.toBeInstanceOf(GateRefused);
    await expect(gate.beforePress(run, moonwort, page, null, {})).rejects.toMatchObject({ outcome: UNCERTAIN });
    expect(commitStates).toHaveLength(0);
  });

  test("unknown result from a previous attempt goes to commit_check with the record attached", async () => {
    const { ledger, plan } = ledgerWithSent(moonwort, { attempt: 1 });
    ledger.markUnknown(ledger.entries[0].seq);
    const { run, commitStates } = fakeRun({ plan, attempt: 2 });
    const gate = new PressGate({ ledger, save: () => true });
    await gate.beforePress(run, moonwort, page, null, {});
    expect(commitStates[0].prior_press).toMatchObject({ state: "unknown" });
  });

  test("a playbook step pressing a different step's control is not asked again", async () => {
    const { ledger, plan } = ledgerWithSent(moonwort);
    ledger.entries[0].step = 3;
    plan.press_ledger = ledger.toJSON();
    const { run, commitStates } = fakeRun({ plan });
    const gate = new PressGate({ ledger, save: () => true });
    await gate.beforePress(run, moonwort, page, null, { playbookStep: 5 });
    expect(commitStates).toHaveLength(0);
  });

  test("a goal-counted press is allowed up to the asked count without asking, then the table applies again", async () => {
    const { ledger, plan } = ledgerWithSent(moonwort);
    ledger.registerAsked(controlRefOf(moonwort, page), String(page.url), ledger.goalHash, 2);
    const { run, commitStates } = fakeRun({ plan, approve: false });
    const gate = new PressGate({ ledger, save: () => true });
    await gate.beforePress(run, moonwort, page, null, {}); // second of two asked presses: no check
    expect(commitStates).toHaveLength(0);
    ledger.markSent(ledger.entries[1].seq, false);
    await expect(gate.beforePress(run, moonwort, page, null, {})).rejects.toMatchObject({ outcome: ESCALATE });
    expect(commitStates).toHaveLength(1); // count exhausted: back to commit_check, which refuses
  });

  test("sent, page unchanged, same form inputs: escalate without asking", async () => {
    const send: Action = { id: "s1", kind: "click", role: "button", label: "Send", node: 31, form: "f" };
    const field: Action = { id: "f1", kind: "fill", role: "textbox", label: "Note", node: 32, form: "f", value: "hi" };
    const formPage: Page = { ...page, actions: [send, field] };
    const plan: Plan = { goal: "Send the note.", values: [] };
    const ledger = new PressLedger(plan);
    ledger.beginCall();
    const entry = ledger.recordPending({
      ref: controlRefOf(send, formPage),
      url: String(page.url),
      goalHash: ledger.goalHash,
      call: ledger.call,
      attempt: 1,
      effect: "commit",
      inputsHash: inputsHashOf(formPage, controlRefOf(send, formPage)),
    });
    ledger.markSent(entry.seq, false);
    const { run, commitStates } = fakeRun({ plan });
    const gate = new PressGate({ ledger, save: () => true });
    await expect(gate.beforePress(run, send, formPage, null, {})).rejects.toMatchObject({ outcome: ESCALATE });
    expect(commitStates).toHaveLength(0);
  });

  test("the other row's Delete is a different control: no check, no refusal", async () => {
    const { ledger, plan } = ledgerWithSent(moonwort);
    const { run, commitStates } = fakeRun({ plan });
    const gate = new PressGate({ ledger, save: () => true });
    await gate.beforePress(run, bistort, page, null, {});
    expect(commitStates).toHaveLength(0);
    expect(ledger.entries).toHaveLength(2);
  });

  test("fill with a different value than a committed fill goes ahead; the same value escalates without asking", async () => {
    const field: Action = { id: "f1", kind: "fill", role: "textbox", label: "Note", node: 21, form: "f", value: "" };
    const formPage: Page = { ...page, actions: [field] };
    const plan: Plan = { goal: "Write the note.", values: [] };
    const ledger = new PressLedger(plan);
    ledger.beginCall();
    const gate = new PressGate({ ledger, save: () => true });
    const { run, commitStates } = fakeRun({ plan });
    const first = await gate.beforePress(run, field, formPage, "hello", {});
    ledger.markSent(first.seq, true);
    ledger.upgradeToCommit(first.seq);
    const second = await gate.beforePress(run, field, formPage, "hello again", {}); // changed value: ahead
    ledger.markSent(second.seq, true);
    ledger.upgradeToCommit(second.seq);
    await expect(gate.beforePress(run, field, formPage, "hello again", {})).rejects.toMatchObject({
      outcome: ESCALATE,
    });
    expect(commitStates).toHaveLength(0);
  });

  test("pending is saved before the token exists; a failed save presses nothing and mints nothing", async () => {
    const plan: Plan = { goal: "Delete the Moonwort tray.", values: [] };
    const ledger = new PressLedger(plan);
    ledger.beginCall();
    const seenAtSave: string[] = [];
    const failing = new PressGate({
      ledger,
      save: () => {
        seenAtSave.push(ledger.entries.at(-1)?.state ?? "none");
        return false;
      },
    });
    const { run, minted } = fakeRun({ plan });
    await expect(failing.beforePress(run, moonwort, page, null, {})).rejects.toMatchObject({ outcome: ESCALATE });
    expect(seenAtSave).toEqual(["pending"]); // recorded (pending) before the save was attempted
    expect(minted).toBe(0);
    expect(ledger.entries.at(-1)?.state).toBe("not_sent");
  });
});

describe("review fixes: forgotten presses", () => {
  test("a committed press whose row text changed on a new load is a prior (unknown), not forgotten", async () => {
    const before: Action = {
      id: "e1",
      kind: "click",
      role: "button",
      label: "申請",
      node: 5,
      context: "山田 未申請",
      change: "control",
    };
    const pageBefore: Page = {
      ...page,
      page_key: [111, String(page.url)],
      actions: [before],
    };
    const plan: Plan = { goal: "山田さん分を申請する。", values: [] };
    const ledger = new PressLedger(plan);
    ledger.beginCall();
    const entry = ledger.recordPending({
      ref: controlRefOf(before, pageBefore),
      url: String(page.url),
      goalHash: ledger.goalHash,
      call: ledger.call,
      attempt: 1,
      effect: "commit",
      inputsHash: null,
    });
    ledger.markSent(entry.seq, true);

    // The page reloads: new document, new node, and the row now reads 申請済.
    const after: Action = { ...before, node: 9, context: "山田 申請済" };
    const pageAfter: Page = { ...page, page_key: [222, String(page.url)], actions: [after] };
    const refBefore = controlRefOf(before, pageBefore);
    const refAfter = controlRefOf(after, pageAfter);
    expect(compareControlRef(refBefore, refAfter, pageAfter.actions)).toBe("unknown");
    expect(ledger.priorsFor(refAfter, String(page.url), pageAfter.actions)).toHaveLength(1);

    const { run, commitStates } = fakeRun({ plan, approve: false });
    const gate = new PressGate({ ledger, save: () => true });
    await expect(gate.beforePress(run, after, pageAfter, null, {})).rejects.toMatchObject({
      outcome: ESCALATE,
    });
    expect(commitStates[0].prior_press).toMatchObject({ state: "sent" });
  });

  test("a press that needs confirmation is refused when the policy cannot be asked", async () => {
    const { ledger, plan } = ledgerWithSent(moonwort, { changed: true });
    const { run, minted } = fakeRun({ plan, noScoreNoul: true });
    const gate = new PressGate({ ledger, save: () => true });
    await expect(gate.beforePress(run, moonwort, page, null, {})).rejects.toMatchObject({ outcome: ESCALATE });
    expect(minted).toBe(0);
    expect(ledger.entries).toHaveLength(1);
  });

  test("a view press that sends is upgraded to commit and saved as soon as the request is observed", async () => {
    const showMore: Action = { id: "e7", kind: "click", role: "button", label: "Show more", node: 7 };
    const plan: Plan = { goal: "Show the rest.", values: [] };
    const ledger = new PressLedger(plan);
    ledger.beginCall();
    const saved: string[] = [];
    let onSent: (() => void) | undefined;
    const gate = new PressGate({
      ledger,
      save: () => {
        saved.push(JSON.stringify(plan.press_ledger));
        return true;
      },
      watchSent: (cb) => {
        onSent = cb;
      },
    });
    const { run } = fakeRun({ plan });
    await gate.beforePress(run, showMore, page, null, {});
    expect(ledger.entries[0].effect).toBe("view");
    expect(saved).toHaveLength(1);
    onSent?.(); // the POST is observed while the press is still in flight, before it settles
    expect(ledger.entries[0].effect).toBe("commit");
    expect(ledger.entries[0].state).toBe("pending"); // not settled yet, but already saved as a commit
    expect(saved.length).toBeGreaterThanOrEqual(2);
    const lastSaved = JSON.parse(saved.at(-1) ?? "{}") as { entries: { effect: string; state: string }[] };
    expect(lastSaved.entries[0]).toMatchObject({ effect: "commit", state: "pending" });
  });
});

describe("PressLedger lifetime helpers", () => {
  test("summary lists commits and uploads for the host; stripping for a kept session drops input hashes", () => {
    const { ledger } = ledgerWithSent(moonwort);
    expect(ledger.hasCommitOrUpload()).toBe(true);
    expect(ledger.summary()).toHaveLength(1);
    const stripped = ledgerForKeptSession(ledger.toJSON());
    expect(stripped.entries[0].inputsHash).toBeNull();
    expect(stripped.entries[0].url).toBe(String(page.url)); // url shape kept (documented limitation)
  });
});

function ledgerForKeptSession(data: ReturnType<PressLedger["toJSON"]>) {
  return PressLedger.stripForKept(data);
}

describe("commit_check is for commits; a resubmit with new inputs is not a repeat", () => {
  test("a non-commit click is not asked about, whatever the hints say", async () => {
    const dismiss: Action = { id: "d1", kind: "click", role: "button", label: "Not now", node: 41 };
    const dialog: Page = { ...page, actions: [dismiss] };
    const { run, commitStates } = fakeRun({ approve: false });
    const gate = new PressGate({ ledger: new PressLedger(run.plan), save: () => true });
    await gate.beforePress(run, dismiss, dialog, null, { destructive: 0.9, score: 1.2, vision: true });
    expect(commitStates).toHaveLength(0);
  });

  test("a commit with the same hints is still asked about", async () => {
    const { run, commitStates } = fakeRun({ approve: false });
    const gate = new PressGate({ ledger: new PressLedger(run.plan), save: () => true });
    await expect(gate.beforePress(run, moonwort, page, null, { destructive: 0.9 })).rejects.toMatchObject({
      outcome: ESCALATE,
    });
    expect(commitStates).toHaveLength(1);
  });

  const send: Action = { id: "s1", kind: "click", role: "button", label: "Send", node: 31, form: "f" };
  const formWith = (value: string): Page => ({
    ...page,
    actions: [send, { id: "f1", kind: "fill", role: "textbox", label: "Note", node: 32, form: "f", value }],
  });

  /** A ledger that already sent `send` once with each of `values` in the Note field, the page changing each time. */
  function sentWith(values: string[]): { ledger: PressLedger; plan: Plan } {
    const plan: Plan = { goal: "Send the note.", values: [] };
    const ledger = new PressLedger(plan);
    ledger.beginCall();
    for (const value of values) {
      const ref = controlRefOf(send, formWith(value));
      const entry = ledger.recordPending({
        ref,
        url: String(page.url),
        goalHash: ledger.goalHash,
        call: ledger.call,
        attempt: 1,
        effect: "commit",
        inputsHash: inputsHashOf(formWith(value), ref),
      });
      ledger.markSent(entry.seq, true);
    }
    return { ledger, plan };
  }

  test("corrected form inputs are pressed without asking", async () => {
    const { ledger, plan } = sentWith(["wrong"]);
    const { run, commitStates } = fakeRun({ plan, approve: false });
    const gate = new PressGate({ ledger, save: () => true });
    await gate.beforePress(run, send, formWith("right"), null, {});
    expect(commitStates).toHaveLength(0);
  });

  test("inputs sent before the latest press still count as sent", async () => {
    const { ledger, plan } = sentWith(["a", "b"]);
    const { run, commitStates } = fakeRun({ plan, approve: false });
    const gate = new PressGate({ ledger, save: () => true });
    await expect(gate.beforePress(run, send, formWith("a"), null, {})).rejects.toMatchObject({ outcome: ESCALATE });
    expect(commitStates).toHaveLength(1);
  });
});

describe("a vision click on something with no element of its own", () => {
  const seat: Action = { kind: "click_box", label: "visual(563,227)", x: 563, y: 227, change: "visual" };
  const map: Page = { ...page, actions: [] };
  const visionTarget = { askedFor: "Next UI control needed for goal: Reserve seat B4.", element: "canvas" };

  test("is a commit, and commit_check is told what the vision model was asked for", async () => {
    const { run, commitStates } = fakeRun({ plan: { goal: "Reserve seat B4.", values: [] } });
    const ledger = new PressLedger(run.plan);
    const gate = new PressGate({ ledger, save: () => true });
    await gate.beforePress(run, seat, map, null, { vision: true, score: 3.6, visionTarget });
    expect(commitStates).toHaveLength(1);
    expect(commitStates[0].vision_target).toEqual({ asked_for: visionTarget.askedFor, element: "canvas" });
    expect(ledger.entries[0].effect).toBe("commit");
  });

  test("a denial presses nothing", async () => {
    const { run, minted } = fakeRun({ approve: false, plan: { goal: "Reserve seat B4.", values: [] } });
    const ledger = new PressLedger(run.plan);
    const gate = new PressGate({ ledger, save: () => true });
    await expect(
      gate.beforePress(run, seat, map, null, { vision: true, score: 3.6, visionTarget }),
    ).rejects.toMatchObject({ outcome: ESCALATE });
    expect(minted).toBe(0);
    expect(ledger.entries).toHaveLength(0);
  });
});
