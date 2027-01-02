/**
 * Press-safety stage 1 in a real browser: the same goal called twice must not send twice when the
 * first send left the page unchanged (docs/design/press-safety.md sections 4-5), same-named row
 * controls are different ControlRefs, and Browser.act refuses an unrecorded mutating press.
 * Stand-in policies only; no model is called.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test } from "vitest";
import { loadTask } from "../../research/tasks.ts";
import { runAgent } from "../../src/agent/index.ts";
import { compareControlRef, controlRefOf, inputsHashOf } from "../../src/agent/press-gate.ts";
import { Browser } from "../../src/browser/index.ts";
import { Recorder } from "../../src/core/metrics.ts";
import type { Action, Page, Plan } from "../../src/core/types.ts";
import { ScriptedPolicy } from "../../src/policies/scripted.ts";
import { ROOT, tmpPath } from "../helpers.ts";
import { find } from "./support.ts";

let browser: Browser | null = null;

afterEach(async () => {
  await browser?.close();
  browser = null;
});

async function open(name: string): Promise<Page> {
  const task = await loadTask(name, ROOT);
  browser = await Browser.open(task.startUrl(ROOT));
  return browser.observe();
}

test("Browser.act refuses a mutating press with no gate token, and a minted token works exactly once", async () => {
  const page = await open("lantern_report_once");
  const send = find(page, (a) => a.label === "Send Kittiwake Pier lantern report");
  if (!send || !browser) throw new Error("send button not observed");
  browser.requirePressGate();
  await expect(browser.act(send, page)).rejects.toMatchObject({ name: "UnrecordedPress" });
  expect(await browser.evaluate("document.body.dataset.sentReports ?? null")).toBeNull();

  const token = browser.mintPressToken();
  await browser.act(send, page, null, token);
  expect(await browser.evaluate("JSON.parse(document.body.dataset.sentReports ?? '[]').length")).toBe(1);
  await expect(browser.act(send, page, null, token)).rejects.toMatchObject({ name: "UnrecordedPress" });
});

test("the same goal called twice does not send the unchanged-page report twice", async () => {
  const task = await loadTask("lantern_report_once", ROOT);
  await open("lantern_report_once");
  if (!browser) throw new Error("no browser");
  browser.requirePressGate();

  // The stand-in session store: what savePress writes is what the next call loads.
  let savedPlan = "";
  const savePress = (): boolean => {
    savedPlan = JSON.stringify(plan);
    return true;
  };
  const recorder = new Recorder(join(tmpPath(), "press-gate-run.jsonl"));
  const plan: Plan = { goal: task.GOAL, steps: [], values: [] };
  try {
    // First call: Send, then the follow-up box has no value in the plan, so the call stops needs_value.
    const first = await runAgent(
      browser,
      new ScriptedPolicy([
        { operation: "CLICK", label: "Send Kittiwake Pier lantern report" },
        { operation: "TYPE_TEXT", label: "Follow-up slip code" },
      ]),
      plan,
      recorder,
      undefined,
      { savePress },
    );
    expect(first.outcome).toBe("NEEDS_VALUE");
    expect(savedPlan).toContain("pending"); // the pending record was saved before the press ran
    // What the session file holds at the end of the call is the plan as it now stands.
    const reloaded: Plan = JSON.parse(JSON.stringify(plan)) as Plan;
    expect(reloaded.press_ledger?.entries.some((e) => e.state === "sent")).toBe(true);

    // Second call, same goal, new stand-in policy that refuses the confirmation check.
    const denying = new ScriptedPolicy([{ operation: "CLICK", label: "Send Kittiwake Pier lantern report" }]);
    denying.scoreNoul = async (_state, items) => new Map(items.map((i) => [i.key, i.key === "commit_ok" ? 0 : 0]));
    const second = await runAgent(browser, denying, reloaded, recorder, undefined, { savePress });
    expect(second.outcome).not.toBe("GOAL_REPORTED");
    const sent = (await browser.evaluate("JSON.parse(document.body.dataset.sentReports ?? '[]')")) as string[];
    expect(sent).toEqual(["Kittiwake Pier lantern"]);
  } finally {
    recorder.close();
  }
});

test("tray_delete_one: the four Delete buttons are four ControlRefs, and pressing another row stays allowed", async () => {
  const page = await open("tray_delete_one");
  if (!browser) throw new Error("no browser");
  const deletes = (page.actions as Action[]).filter((a) => a.label === "Delete");
  expect(deletes).toHaveLength(4);
  const refs = deletes.map((a: Action) => controlRefOf(a, page));
  for (let i = 0; i < refs.length; i++) {
    for (let j = i + 1; j < refs.length; j++) {
      expect(compareControlRef(refs[i], refs[j])).toBe("different");
    }
  }

  const task = await loadTask("tray_delete_one", ROOT);
  const recorder = new Recorder(join(tmpPath(), "press-gate-tray.jsonl"));
  try {
    const plan: Plan = { goal: task.GOAL, steps: [], values: [] };
    const opts = { savePress: () => true };
    // Delete Moonwort through the loop, then Bistort in a second call with the same plan.
    // While both rows exist they are different controls; once Moonwort's row is gone its recorded
    // scope no longer appears on the page, so the next Delete is "unknown" identity and must be
    // confirmed (design section 1) — the approving stand-in policy confirms it.
    await runAgent(
      browser,
      new ScriptedPolicy([{ operation: "CLICK", label: "Delete", row: "Moonwort tray" }]),
      plan,
      recorder,
      undefined,
      opts,
    );
    const again: Plan = JSON.parse(JSON.stringify(plan)) as Plan;
    const approving = new ScriptedPolicy([{ operation: "CLICK", label: "Delete", row: "Bistort tray" }]);
    approving.scoreNoul = async (_state, items) => new Map(items.map((i) => [i.key, i.key === "commit_ok" ? 1 : 0]));
    await runAgent(browser, approving, again, recorder, undefined, opts);
    const deleted = (await browser.evaluate("JSON.parse(document.body.dataset.deleted ?? '[]')")) as string[];
    expect(deleted).toEqual(expect.arrayContaining(["moonwort", "bistort"]));
  } finally {
    recorder.close();
  }
});

test("scrolling between two sends does not make the same inputs look new", async () => {
  const file = join(tmpPath(), "scroll.html");
  writeFileSync(
    file,
    `<form onsubmit="return false"><label for=a>Name</label><input id=a value="Kit"><div style="height:450px"></div>
<label for=b>Code</label><input id=b value="A1"><button>Send report</button></form><div style="height:450px"></div>`,
  );
  browser = await Browser.open(pathToFileURL(file).href);
  const hashNow = async (): Promise<string | null> => {
    const page = (await browser?.observe()) as Page;
    return inputsHashOf(page, controlRefOf(find(page, (a) => a.label === "Send report") as Action, page));
  };
  const top = await hashNow();
  await browser.evaluate("window.scrollTo(0, 200)");
  expect(await hashNow()).toBe(top);
  expect(top).not.toBeNull();
});

test("a later goal asking for more presses is not held back by the earlier goal's count", async () => {
  const file = join(tmpPath(), "plus.html");
  writeFileSync(
    file,
    `<p id=n>0</p><button type="button" onclick="n.textContent=Number(n.textContent)+1">Add seat</button>`,
  );
  browser = await Browser.open(pathToFileURL(file).href);
  browser.requirePressGate();
  const recorder = new Recorder(join(tmpPath(), "press-gate-count.jsonl"));
  const call = async (plan: Plan): Promise<void> => {
    if (!browser) throw new Error("no browser");
    const policy = new ScriptedPolicy([{ operation: "CLICK", label: "Add seat" }], ["times_2"]);
    await runAgent(browser, policy, plan, recorder, undefined, { savePress: () => true });
  };
  try {
    const plan: Plan = { goal: "Press Add seat 2 times.", steps: [], values: [] };
    await call(plan);
    expect(await browser.evaluate("document.getElementById('n').textContent")).toBe("2");
    await call({ ...plan, goal: "Press Add seat 2 more times." });
    expect(await browser.evaluate("document.getElementById('n').textContent")).toBe("4");
  } finally {
    recorder.close();
  }
});

test.each([
  ["unnamed forms", "", ""],
  ["forms sharing a name", 'name="pay"', 'name="pay"'],
])("a form added above on a new load does not make the sent button another one: %s", async (_kind, attrs, added) => {
  const file = join(tmpPath(), "shift.html");
  const form = (a: string, label: string) => `<form ${a}><input aria-label="${label}"><button>Send</button></form>`;
  const observed = async (html: string) => {
    writeFileSync(file, html);
    await browser?.close();
    browser = await Browser.open(pathToFileURL(file).href);
    const page = await browser.observe();
    const sends = (page.actions as Action[]).filter((a) => a.label === "Send");
    return { page, sends };
  };
  const other = `<form><input aria-label="Other"><button type=button>Other</button></form>`;
  const before = await observed(form(attrs, "Note") + other);
  const after = await observed(form(added, "Search") + form(attrs, "Note") + other);
  const recorded = controlRefOf(before.sends[0] as Action, before.page);
  const moved = controlRefOf(after.sends[1] as Action, after.page);
  expect(compareControlRef(recorded, moved, after.page.actions as Action[])).not.toBe("different");
});
