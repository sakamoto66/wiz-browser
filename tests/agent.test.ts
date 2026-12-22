/** Offline loop behaviour with a fake browser. No model or Chrome. */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { noteNotVisible } from "../src/agent/execute.ts";
import { stopReason } from "../src/agent/guards.ts";
import { type Actor, Budget, runAgent } from "../src/agent/index.ts";
import { REPEATED_CLICK } from "../src/agent/outcomes.ts";
import { Recorder } from "../src/core/metrics.ts";
import {
  Decision,
  type HistoryEntry,
  type ModelCall,
  MutationUncertain,
  modelCall,
  type Page,
  type Plan,
  PolicyError,
  StalePage,
} from "../src/core/types.ts";
import { readEvents, tmpPath } from "./helpers.ts";

const FILL = { id: "e1", kind: "fill", label: "Destination", node: 1, value: "" };
const CLICK = { id: "e2", kind: "click", label: "Go", node: 2 };

const page = (marker = "a"): Page => ({ url: "u", title: "t", text: "x", actions: [FILL, CLICK], marker });

class FakeBrowser implements Actor {
  actErrors: Error[];
  acts: [string, string | null][] = [];
  count = 0;
  observes = 0;

  constructor(actErrors: Error[] = []) {
    this.actErrors = [...actErrors];
  }

  async observe(): Promise<Page> {
    this.observes += 1;
    this.count += 1;
    return page(String(this.count));
  }

  async fresh(): Promise<boolean> {
    return true;
  }

  async sentRequest(): Promise<boolean> {
    return false;
  }

  async act(action: Page, _page: Page, text: string | null = null): Promise<void> {
    this.acts.push([action.id, text]);
    const error = this.actErrors.shift();
    if (error) throw error;
  }
}

class FakePolicy {
  name = "jev";
  calls: ModelCall[] = [];
  decisions: (Decision | Error)[];

  constructor(decisions: (Decision | Error)[]) {
    this.decisions = [...decisions];
  }

  config() {
    return {};
  }

  async choose(): Promise<Decision> {
    this.calls.push(modelCall("p", "m", "choose", 1));
    const result = this.decisions.shift();
    if (result instanceof Error) throw result;
    if (!result) throw new Error("FakePolicy ran out of decisions");
    return result;
  }
}

const PLAN: Plan = { goal: "g", values: [{ label: "Destination", value: "Lisbon" }] };

let recorder: Recorder;

beforeEach(() => {
  recorder = new Recorder(join(tmpPath(), "run.jsonl"));
});

afterEach(() => {
  recorder.close();
});

const run = (browser: Actor, decisions: (Decision | Error)[], budget?: Budget, history?: HistoryEntry[]) =>
  runAgent(browser, new FakePolicy(decisions), PLAN, recorder, budget, { history });

test("DONE is reported without claiming success", async () => {
  const result = await run(new FakeBrowser(), [new Decision("DONE")]);
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect("verified" in result).toBe(false);
});

test("NEEDS_HUMAN and BLOCKED return to Claude", async () => {
  expect((await run(new FakeBrowser(), [new Decision("NEEDS_HUMAN")])).outcome).toBe("NEEDS_HUMAN");
  expect((await run(new FakeBrowser(), [new Decision("BLOCKED")])).outcome).toBe("BLOCKED");
});

test("a stale page chooses again", async () => {
  const browser = new FakeBrowser([new StalePage("moved")]);
  const result = await run(browser, [new Decision("CLICK", CLICK), new Decision("CLICK", CLICK), new Decision("DONE")]);
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(result.actions).toBe(1);
  expect(result.decisions).toBe(3);
});

test("a choice dropped because the page changed, or never made, is logged", async () => {
  class Moving extends FakeBrowser {
    checks = [true, false]; // The page is fresh when asked about, and has changed once the answer is in.
    override async fresh() {
      return this.checks.shift() ?? true;
    }
    async staleParts() {
      return ["semantics"];
    }
  }
  const result = await run(new Moving(), [new Decision("DONE"), new StalePage("moved"), new Decision("DONE")]);
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(result.decisions).toBe(3);
  const dropped = readEvents(recorder.path)
    .filter((e) => e.type === "decision_dropped")
    .map((e) => [e.operation, e.reason, e.changed]);
  expect(dropped).toEqual([
    ["DONE", "page changed after the choice", ["semantics"]],
    [null, "moved", undefined],
  ]);
});

test("a refused stale choice is noted without counting as an action", async () => {
  const history: HistoryEntry[] = [];
  const result = await run(
    new FakeBrowser([new StalePage("moved")]),
    [new Decision("CLICK", CLICK), new Decision("DONE")],
    undefined,
    history,
  );
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(result.actions).toBe(0);
  expect(history[0].operation).toBe("STALE");
  expect(history[0].action).toContain("did not run: moved");
  expect(history[0].page_changed).toBe(true); // The page moved on, so this is not being stuck.
  const stale = readEvents(recorder.path)
    .filter((e) => e.type === "stale")
    .map((e) => [e.wanted, e.target, e.reason]);
  expect(stale).toEqual([["CLICK", "Go", "moved"]]);
});

test("a target refused on an unchanged page is stuck after three tries", async () => {
  class Covered extends FakeBrowser {
    override async observe() {
      return page("same");
    }
  }
  const browser = new Covered(Array.from({ length: 5 }, () => new StalePage("Target changed or is covered")));
  const result = await run(
    browser,
    Array.from({ length: 5 }, () => new Decision("CLICK", CLICK)),
  );
  expect(result.outcome).toBe("STUCK");
  expect(result.decisions).toBe(3);
  expect(result.actions).toBe(0);
});

test("a stale observation after an action ran is not noted as refused", async () => {
  class SlowToSettle extends FakeBrowser {
    override async observe() {
      if (this.acts.length && this.observes === 1) {
        this.observes += 1;
        throw new StalePage("Page did not settle");
      }
      return super.observe();
    }
  }
  const history: HistoryEntry[] = [];
  const result = await run(
    new SlowToSettle(),
    [new Decision("CLICK", CLICK), new Decision("DONE")],
    undefined,
    history,
  );
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(history.map((h) => h.operation)).toEqual(["CLICK"]);
});

test("an uncertain mutation stops and is never retried", async () => {
  const browser = new FakeBrowser([new MutationUncertain("interrupted")]);
  const result = await run(browser, [new Decision("CLICK", CLICK), new Decision("CLICK", CLICK)]);
  expect(result.outcome).toBe("UNCERTAIN");
  expect(browser.acts).toHaveLength(1);
});

test("rejected model output is logged and executes nothing", async () => {
  const browser = new FakeBrowser();
  const result = await run(browser, [new PolicyError("invalid")]);
  expect(result.outcome).toBe("JEV_FAILED");
  expect(browser.acts).toEqual([]);
  expect(recorder.calls).toHaveLength(1);
  expect(result.jev).toBeUndefined();
});

test("why Jev refused goes with JEV_FAILED, for the log", async () => {
  const diagnostic = { http_status: 400, request_chars: 90000, error: "too long" };
  const result = await run(new FakeBrowser(), [new PolicyError("Jev returned HTTP 400", diagnostic)]);
  expect([result.outcome, result.detail, result.jev]).toEqual(["JEV_FAILED", "Jev returned HTTP 400", diagnostic]);
});

test("the budget stops the attempt", async () => {
  const wait = new Decision("WAIT", { id: "wait", kind: "wait", label: "Wait" });
  const result = await run(new FakeBrowser(), Array(5).fill(wait), new Budget(2));
  expect(result.outcome).toBe("ATTEMPT_BUDGET");
  expect(result.actions).toBe(2);
});

test("what the host agent ran itself does not spend the action budget", () => {
  const history = (decided_by: string) =>
    [1, 2].map((step) => ({
      step,
      attempt: 1,
      decided_by,
      operation: "CLICK",
      kind: "click",
      action: `Item ${step}`,
      text: null,
      url: "https://example.test/",
      page_changed: true,
    }));
  const page = { url: "https://example.test/", actions: [] } as unknown as Page;
  expect(stopReason(history("host"), page, 1, new Budget(2), 0)).toBeNull();
  expect(stopReason(history("jev"), page, 1, new Budget(2), 0)?.[0]).toBe("ATTEMPT_BUDGET");
});

test("three unchanged pages are stuck", async () => {
  class Static extends FakeBrowser {
    override async observe() {
      return page("same");
    }
  }
  const result = await run(new Static(), Array(3).fill(new Decision("CLICK", CLICK)));
  expect(result.outcome).toBe("STUCK");
});

test("a click that sent a request and changed nothing is not pressed again, even after a wait", async () => {
  class Static extends FakeBrowser {
    override async sentRequest() {
      return true;
    }
    override async observe() {
      return page("same");
    }
  }
  const browser = new Static();
  const wait = new Decision("WAIT", { id: "wait", kind: "wait", label: "Wait" });
  const result = await run(browser, [new Decision("CLICK", CLICK), wait, new Decision("CLICK", CLICK)]);
  expect(result.outcome).toBe("STUCK");
  expect(result.detail).toBe(REPEATED_CLICK);
  expect(browser.acts.map(([id]) => id)).toEqual([CLICK.id, "wait"]);
  expect(readEvents(recorder.path).filter((e) => e.type === "repeat_refused")).toHaveLength(1);
  // The next run starts afresh: Claude has looked and may have asked for the press.
  const again = await run(browser, [new Decision("CLICK", CLICK), new Decision("DONE")]);
  expect(again.outcome).toBe("GOAL_REPORTED");
});

test("a click that sent nothing may be pressed again on an unchanged page", async () => {
  class Counter extends FakeBrowser {
    override async observe() {
      return page("same");
    }
  }
  const browser = new Counter();
  const result = await run(browser, [new Decision("CLICK", CLICK), new Decision("CLICK", CLICK), new Decision("DONE")]);
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(browser.acts).toHaveLength(2);
});

test("other changes of the page between the presses do not free the control, and other controls stay free", async () => {
  class Menu extends FakeBrowser {
    override async sentRequest() {
      return this.acts.at(-1)?.[0] === CLICK.id;
    }
    // The first press changes nothing; opening the menu changes the page.
    override async observe() {
      return page(String(this.acts.filter(([id]) => id !== CLICK.id).length));
    }
  }
  const browser = new Menu();
  const menu = { ...CLICK, id: "e9", node: 9, label: "Menu" };
  const result = await run(browser, [
    new Decision("CLICK", CLICK),
    new Decision("CLICK", menu),
    new Decision("CLICK", menu),
    new Decision("CLICK", CLICK),
  ]);
  expect(result.detail).toBe(REPEATED_CLICK);
  expect(browser.acts.map(([id]) => id)).toEqual([CLICK.id, "e9", "e9"]);
});

test("a control may be pressed again once the URL has changed", async () => {
  class Moves extends FakeBrowser {
    override async sentRequest() {
      return true;
    }
    override async observe() {
      const moved = this.acts.length >= 2;
      return { ...page(moved ? "after" : "before"), url: moved ? "next" : "u" };
    }
  }
  const browser = new Moves();
  const other = { ...CLICK, id: "e9", node: 9, label: "Other" };
  const result = await run(browser, [
    new Decision("CLICK", CLICK),
    new Decision("CLICK", other),
    new Decision("CLICK", CLICK),
    new Decision("DONE"),
  ]);
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(browser.acts).toHaveLength(3);
});

test("a value chosen by Jev is typed and a missing one types nothing", async () => {
  const browser = new FakeBrowser();
  const result = await run(browser, [
    new Decision("TYPE_TEXT", FILL, { text: "Lisbon" }),
    new Decision("TYPE_TEXT", FILL),
  ]);
  expect(browser.acts).toEqual([["e1", "Lisbon"]]);
  expect(result.outcome).toBe("NEEDS_VALUE");
  expect(result.field?.label).toBe("Destination");
});

test("the run log names the value and region, never the typed text", async () => {
  const browser = new FakeBrowser();
  const at = { ...FILL, region: "main/form:Search" };
  const start = { ...page(), url: "https://x.test/s?q=secret#a=b" };
  await runAgent(
    browser,
    new FakePolicy([new Decision("TYPE_TEXT", at, { text: "Lisbon" }), new Decision("DONE")]),
    PLAN,
    recorder,
    undefined,
    { page: start },
  );
  const step = readEvents(recorder.path).find((e) => e.type === "step");
  expect(step).toMatchObject({ value: "Destination", text_chars: 6, region: "main/form:Search" });
  expect(step.url).toBe("https://x.test/s?q=%3Credacted%3E#%3Credacted%3E");
  expect(JSON.stringify(readEvents(recorder.path))).not.toContain("Lisbon");
  expect(readEvents(recorder.path).filter((e) => e.type === "page")).toHaveLength(1);
});

test("history is extended in place with the attempt", async () => {
  const history: HistoryEntry[] = Array.from({ length: 3 }, () => ({ attempt: 1, kind: "click", page_changed: false }));
  const result = await runAgent(
    new FakeBrowser(),
    new FakePolicy([new Decision("CLICK", CLICK), new Decision("DONE")]),
    { ...PLAN, attempt: 2 },
    recorder,
    undefined,
    { history },
  );
  expect(result.outcome).toBe("GOAL_REPORTED"); // Attempt 1 being stuck does not stop attempt 2.
  expect(history.at(-1)?.attempt).toBe(2);
});

test("a target Jev cannot see runs nothing, re-observes the page, and is noted", async () => {
  const browser = new FakeBrowser();
  const missing = new Decision("NOT_VISIBLE", null, { wanted: "CLICK" });
  const history: HistoryEntry[] = [];
  const result = await run(browser, [missing, new Decision("CLICK", CLICK), new Decision("DONE")], undefined, history);
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(browser.acts).toEqual([["e2", null]]);
  expect(browser.observes).toBe(3); // Initial observe + read-only re-observe after NOT_VISIBLE + observe after CLICK.
  expect(history[0].kind).toBe("missing");
  expect(history[0].page_changed).toBe(false);
  expect(result.actions).toBe(1); // Not counted against the budget.
});

test("the log counts what was offered in view and beyond it when a target was not listed", async () => {
  const path = join(tmpPath(), "run.jsonl");
  const recorder = new Recorder(path);
  const beyond = { id: "e3", kind: "click", label: "Far", node: 3, offscreen: true };
  const shown = { ...page(), actions: [FILL, CLICK, beyond], omitted_beyond: 4 };
  await noteNotVisible(new FakeBrowser(), recorder, [], shown, new Decision("NOT_VISIBLE", null), 1);
  recorder.close();
  expect(readEvents(path)[0].offered).toMatchObject({ in_view: 2, offscreen: 1, omitted_beyond: 4 });
});

test("a missing target's history entry names the scrollable regions offered, and only when there are some", async () => {
  const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
  const region = { id: "scroll_area_2_down", kind: "scroll_element", label: "Scroll area 2 down", node: 9 };
  const history: HistoryEntry[] = [];
  const decision = new Decision("NOT_VISIBLE", null, { wanted: "CLICK" });
  await noteNotVisible(new FakeBrowser(), recorder, history, { ...page(), actions: [CLICK, region] }, decision, 1);
  await noteNotVisible(new FakeBrowser(), recorder, history, { ...page(), actions: [CLICK] }, decision, 1);
  recorder.close();
  expect(history[0].action).toBe(
    "Wanted to CLICK, but the needed element was not listed. Nothing ran. Scrollable regions offered: SCROLL_AREA_2_DOWN",
  );
  expect(history[1].action).toBe("Wanted to CLICK, but the needed element was not listed. Nothing ran");
});

test("three targets Jev cannot see are stuck", async () => {
  const missing = new Decision("NOT_VISIBLE", null, { wanted: "CLICK" });
  const result = await run(new FakeBrowser(), [missing, missing, missing]);
  expect(result.outcome).toBe("STUCK");
});

class ShootingBrowser extends FakeBrowser {
  shots = 0;
  fail = false;

  async screenshot(): Promise<Buffer> {
    this.shots += 1;
    if (this.fail) throw new Error("capture failed");
    return Buffer.from(`png${this.shots}`);
  }
}

test("screenshots are taken only when WIZ_BROWSER_SCREENSHOTS=1", async () => {
  const browser = new ShootingBrowser();
  await run(browser, [new Decision("CLICK", CLICK), new Decision("DONE")]);
  expect(browser.shots).toBe(0);
  expect(readEvents(recorder.path).some((e) => e.type === "screenshot")).toBe(false);
});

test("each action is followed by a screenshot beside the log", async () => {
  vi.stubEnv("WIZ_BROWSER_SCREENSHOTS", "1");
  const browser = new ShootingBrowser();
  await run(browser, [new Decision("CLICK", CLICK), new Decision("CLICK", CLICK), new Decision("DONE")]);
  const shots = readEvents(recorder.path).filter((e) => e.type === "screenshot");
  expect(shots.map((e) => [e.step, e.display_step, e.attempt, e.after, e.file])).toEqual([
    [1, 1, 1, "action", join("run-screenshots", "step-0001-attempt-1.png")],
    [2, 2, 1, "action", join("run-screenshots", "step-0002-attempt-1.png")],
  ]);
  expect(readFileSync(join(dirname(recorder.path), shots[1].file), "utf8")).toBe("png2");
});

test("RunOptions.screenshots overrides WIZ_BROWSER_SCREENSHOTS env in both directions", async () => {
  const browserOn = new ShootingBrowser();
  await runAgent(
    browserOn,
    new FakePolicy([new Decision("CLICK", CLICK), new Decision("DONE")]),
    PLAN,
    recorder,
    undefined,
    { screenshots: true },
  );
  expect(browserOn.shots).toBe(1);
  expect(readEvents(recorder.path).filter((e) => e.type === "screenshot")).toHaveLength(1);

  vi.stubEnv("WIZ_BROWSER_SCREENSHOTS", "1");
  const browserOff = new ShootingBrowser();
  await runAgent(
    browserOff,
    new FakePolicy([new Decision("CLICK", CLICK), new Decision("DONE")]),
    PLAN,
    recorder,
    undefined,
    { screenshots: false },
  );
  expect(browserOff.shots).toBe(0);
});

test("a failed screenshot is logged and the run goes on", async () => {
  vi.stubEnv("WIZ_BROWSER_SCREENSHOTS", "1");
  const browser = new ShootingBrowser();
  browser.fail = true;
  const result = await run(browser, [new Decision("CLICK", CLICK), new Decision("DONE")]);
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(result.actions).toBe(1);
  const failed = readEvents(recorder.path).filter((e) => e.type === "screenshot_failed");
  expect(failed.map((e) => [e.step, e.error])).toEqual([[1, "capture failed"]]);
});

test("maskUrls hides query values in any URL inside a message", async () => {
  const { maskUrls } = await import("../src/core/metrics.ts");
  expect(maskUrls('navigating to "https://a.example/p?id=7&k=v", waiting')).toBe(
    'navigating to "https://a.example/p?id=%3Credacted%3E&k=%3Credacted%3E", waiting',
  );
});

test("ESCALATE returns to Claude as its own outcome, with the attempt still open", async () => {
  const result = await run(new FakeBrowser(), [new Decision("ESCALATE")]);
  expect(result.outcome).toBe("ESCALATE");
  expect(result.actions).toBe(0);
});

test("Claude's answer is not an action: it does not count against the budget or hide a stuck run", async () => {
  const history: HistoryEntry[] = [1, 2].map((step) => ({
    step,
    attempt: 1,
    kind: "click",
    operation: "CLICK",
    action: "x",
    text: null,
    url: "u",
    page_changed: false,
  }));
  history.push({
    step: 3,
    attempt: 1,
    kind: "answer",
    operation: "ANSWER",
    action: "The host agent answered",
    page_changed: true,
  });
  const result = await run(new FakeBrowser(), [new Decision("DONE")], new Budget(3, 10), history);
  expect(result.outcome).toBe("GOAL_REPORTED"); // Two of three actions used; the answer is not a third.
});

const entry = (operation: string, kind: string, changed: boolean): HistoryEntry => ({
  step: 1,
  attempt: 1,
  kind,
  operation,
  action: operation,
  text: null,
  url: "u",
  page_changed: changed,
});

test("three round trips of scrolling stop the run as STUCK, though every scroll changed the page", async () => {
  const history = ["SCROLL_DOWN", "SCROLL_UP", "SCROLL_DOWN", "SCROLL_UP", "SCROLL_DOWN", "SCROLL_UP"].map((op) =>
    entry(op, "scroll", true),
  );
  const policy = new FakePolicy([]);
  const res = await runAgent(new FakeBrowser(), policy, { ...PLAN }, recorder, new Budget(), { history });
  expect(res.outcome).toBe("STUCK");
  expect(res.detail).toContain("scrolled up and down");
  expect(policy.calls).toHaveLength(0); // Jev was not asked again.
});

test("three round trips of one nested scroll area stop the run as STUCK", async () => {
  const history = [
    "SCROLL_AREA_17_DOWN",
    "SCROLL_AREA_17_UP",
    "SCROLL_AREA_17_DOWN",
    "SCROLL_AREA_17_UP",
    "SCROLL_AREA_17_DOWN",
    "SCROLL_AREA_17_UP",
  ].map((op) => entry(op, "scroll_element", true));
  const policy = new FakePolicy([]);
  const result = await runAgent(new FakeBrowser(), policy, { ...PLAN }, recorder, new Budget(), { history });

  expect(result.outcome).toBe("STUCK");
  expect(result.detail).toContain("scrolled up and down");
  expect(policy.calls).toHaveLength(0);
});

test("scrolling that is not a back and forth, or has another action between, is not a loop", async () => {
  const down = ["SCROLL_DOWN", "SCROLL_DOWN", "SCROLL_UP", "SCROLL_DOWN", "SCROLL_UP", "SCROLL_DOWN"].map((op) =>
    entry(op, "scroll", true),
  );
  const result = await runAgent(
    new FakeBrowser(),
    new FakePolicy([new Decision("DONE")]),
    { ...PLAN },
    recorder,
    new Budget(),
    { history: down },
  );
  expect(result.outcome).toBe("GOAL_REPORTED");
});

test("consecutive down actions on one nested scroll area are progress, not a loop", async () => {
  const history = Array.from({ length: 6 }, () => entry("SCROLL_AREA_17_DOWN", "scroll_element", true));
  const result = await runAgent(
    new FakeBrowser(),
    new FakePolicy([new Decision("DONE")]),
    { ...PLAN },
    recorder,
    new Budget(),
    { history },
  );

  expect(result.outcome).toBe("GOAL_REPORTED");
});

test("alternating actions on different nested scroll areas are not one loop", async () => {
  const history = [
    "SCROLL_AREA_17_DOWN",
    "SCROLL_AREA_23_UP",
    "SCROLL_AREA_17_UP",
    "SCROLL_AREA_23_DOWN",
    "SCROLL_AREA_17_DOWN",
    "SCROLL_AREA_23_UP",
  ].map((op) => entry(op, "scroll_element", true));
  const result = await runAgent(
    new FakeBrowser(),
    new FakePolicy([new Decision("DONE")]),
    { ...PLAN },
    recorder,
    new Budget(),
    { history },
  );

  expect(result.outcome).toBe("GOAL_REPORTED");
});

test("six identical click/hover actions or three A-B round trips stop as STUCK, even when page_changed is true", async () => {
  const clickEntry = (action: string, url = "u", kind = "click"): HistoryEntry => ({
    ...entry("CLICK", kind, true),
    action,
    url,
  });

  // 1. Six identical clicks in a row -> STUCK without asking Jev.
  const sameSix = Array.from({ length: 6 }, () => clickEntry("Purchase Date"));
  const policy1 = new FakePolicy([]);
  const sameRes = await runAgent(new FakeBrowser(), policy1, { ...PLAN }, recorder, new Budget(), {
    history: [...sameSix],
  });
  expect(sameRes.outcome).toBe("STUCK");
  expect(sameRes.detail).toContain("repeated the same actions in a loop");
  expect(policy1.calls).toHaveLength(0);

  // 2. Three A <-> B round trips -> STUCK without asking Jev.
  const roundTrips = [
    clickEntry("Edit", "u1"),
    clickEntry("Back", "u2"),
    clickEntry("Edit", "u1"),
    clickEntry("Back", "u2"),
    clickEntry("Edit", "u1"),
    clickEntry("Back", "u2"),
  ];
  const policy2 = new FakePolicy([]);
  const altRes = await runAgent(new FakeBrowser(), policy2, { ...PLAN }, recorder, new Budget(), {
    history: roundTrips,
  });
  expect(altRes.outcome).toBe("STUCK");
  expect(altRes.detail).toContain("repeated the same actions in a loop");
  expect(policy2.calls).toHaveLength(0);
});

test("five identical clicks, answer resets, and fill actions do not trigger actionLooping", async () => {
  const clickEntry = (action: string, kind = "click"): HistoryEntry => ({
    ...entry("CLICK", kind, true),
    action,
  });

  // Five identical clicks (e.g. thermostat stepping) are allowed.
  const five = Array.from({ length: 5 }, () => clickEntry("Warmer"));
  const resFive = await runAgent(
    new FakeBrowser(),
    new FakePolicy([new Decision("DONE")]),
    { ...PLAN },
    recorder,
    new Budget(),
    { history: five },
  );
  expect(resFive.outcome).toBe("GOAL_REPORTED");

  // An answer entry resets the window.
  const afterAnswer = [
    ...Array.from({ length: 3 }, () => clickEntry("Warmer")),
    entry("ANSWER", "answer", true),
    ...Array.from({ length: 5 }, () => clickEntry("Warmer")),
  ];
  const resReset = await runAgent(
    new FakeBrowser(),
    new FakePolicy([new Decision("DONE")]),
    { ...PLAN },
    recorder,
    new Budget(),
    { history: afterAnswer },
  );
  expect(resReset.outcome).toBe("GOAL_REPORTED");

  // Six fill actions do not trigger click/hover loop detection.
  const fills = Array.from({ length: 6 }, () => clickEntry("Search", "fill"));
  const resFills = await runAgent(
    new FakeBrowser(),
    new FakePolicy([new Decision("DONE")]),
    { ...PLAN },
    recorder,
    new Budget(),
    { history: fills },
  );
  expect(resFills.outcome).toBe("GOAL_REPORTED");
});

test("two identical no-op hover/scroll actions stop as STUCK, while counter clicks and non-matching entries wait for three", async () => {
  const noop = (action: string, kind = "click", url = "u"): HistoryEntry => ({
    ...entry(kind === "hover" ? "HOVER" : kind === "scroll" ? "SCROLL_DOWN" : "CLICK", kind, false),
    action,
    url,
  });

  // 1. Two identical hover or scroll no-ops -> STUCK without asking Jev a 3rd time.
  for (const sameTwo of [
    [noop("Reports", "hover"), noop("Reports", "hover")],
    [noop("Scroll down", "scroll"), noop("Scroll down", "scroll")],
  ]) {
    const policy1 = new FakePolicy([]);
    const stopRes = await runAgent(new FakeBrowser(), policy1, { ...PLAN }, recorder, new Budget(), {
      history: [...sameTwo],
    });
    expect(stopRes.outcome).toBe("STUCK");
    expect(stopRes.detail).toContain("repeated the same action twice without a page change");
    expect(policy1.calls).toHaveLength(0);
  }

  // 2. Two different no-op actions do not trigger repeatedNoEffect.
  const diffTwo = [noop("Marketing", "hover"), noop("Reports", "hover")];
  const resDiff = await runAgent(
    new FakeBrowser(),
    new FakePolicy([new Decision("DONE")]),
    { ...PLAN },
    recorder,
    new Budget(),
    { history: diffTwo },
  );
  expect(resDiff.outcome).toBe("GOAL_REPORTED");

  // 3. click (e.g. local counter Add guest), wait, and missing do not trigger repeatedNoEffect, and answer resets the window.
  for (const ignored of [
    [noop("Add guest", "click"), noop("Add guest", "click")],
    [noop("WAIT", "wait"), noop("WAIT", "wait")],
    [noop("NOT_VISIBLE", "missing"), noop("NOT_VISIBLE", "missing")],
    [noop("Reports", "hover"), entry("ANSWER", "answer", true), noop("Reports", "hover")],
  ]) {
    const res = await runAgent(
      new FakeBrowser(),
      new FakePolicy([new Decision("DONE")]),
      { ...PLAN },
      recorder,
      new Budget(),
      { history: ignored },
    );
    expect(res.outcome).toBe("GOAL_REPORTED");
  }
});

test("two missing targets stop early on a page with a canvas, but not on a page without parts it cannot see", async () => {
  const missing = () => [entry("NOT_VISIBLE", "missing", false), entry("NOT_VISIBLE", "missing", false)];
  const withCanvas: Page = {
    ...page(),
    status: { kind: "ready", unseen: { frames: 0, canvases: 1, objects: 0 } },
  };
  class CanvasBrowser extends FakeBrowser {
    override async observe(): Promise<Page> {
      return withCanvas;
    }
  }
  const stopped = await runAgent(new CanvasBrowser(), new FakePolicy([]), { ...PLAN }, recorder, new Budget(), {
    history: missing(),
    page: withCanvas,
  });
  expect(stopped.outcome).toBe("STUCK");
  expect(stopped.detail).toContain("parts wiz-browser cannot see");
  const plain = await runAgent(
    new FakeBrowser(),
    new FakePolicy([new Decision("DONE")]),
    { ...PLAN },
    recorder,
    new Budget(),
    { history: missing() },
  );
  expect(plain.outcome).toBe("GOAL_REPORTED"); // Without unseen parts, it takes three, as before.
});

test("after Claude's answer, the scroll loop and the missing target are counted again from that point", async () => {
  const answer = (): HistoryEntry => ({ ...entry("ANSWER", "answer", true), operation: "ANSWER" });
  const loop = ["SCROLL_DOWN", "SCROLL_UP", "SCROLL_DOWN", "SCROLL_UP", "SCROLL_DOWN", "SCROLL_UP"].map((op) =>
    entry(op, "scroll", true),
  );
  // The six scrolls came before the answer: Jev is asked.
  const result = await runAgent(
    new FakeBrowser(),
    new FakePolicy([new Decision("DONE")]),
    { ...PLAN },
    recorder,
    new Budget(),
    {
      history: [...loop, answer()],
    },
  );
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(result.decisions).toBe(1); // Jev was asked once.
  // Three round trips after the answer stop again.
  const again = await runAgent(new FakeBrowser(), new FakePolicy([]), { ...PLAN }, recorder, new Budget(), {
    history: [answer(), ...loop],
  });
  expect(again.outcome).toBe("STUCK");

  const withCanvas: Page = { ...page(), status: { kind: "ready", unseen: { frames: 0, canvases: 1, objects: 0 } } };
  class CanvasBrowser extends FakeBrowser {
    override async observe(): Promise<Page> {
      return withCanvas;
    }
  }
  const missing = () => [entry("NOT_VISIBLE", "missing", false), entry("NOT_VISIBLE", "missing", false)];
  const asked2 = await runAgent(
    new CanvasBrowser(),
    new FakePolicy([new Decision("DONE")]),
    { ...PLAN },
    recorder,
    new Budget(),
    {
      history: [...missing(), answer()],
      page: withCanvas,
    },
  );
  expect(asked2.outcome).toBe("GOAL_REPORTED"); // Two missing targets before the answer do not stop it.
  expect(asked2.decisions).toBe(1);
  const stopped = await runAgent(new CanvasBrowser(), new FakePolicy([]), { ...PLAN }, recorder, new Budget(), {
    history: [answer(), ...missing()],
    page: withCanvas,
  });
  expect(stopped.outcome).toBe("STUCK"); // Two new ones after it do.
});

test("a read-only session refuses the action Jev chose, before anything runs", async () => {
  const buy = { id: "e3", kind: "click", label: "Buy now", node: 3, change: "form" };
  const browser = new FakeBrowser();
  const result = await runAgent(browser, new FakePolicy([new Decision("CLICK", buy)]), PLAN, recorder, undefined, {
    readOnly: { allow: [] },
  });
  expect(result.outcome).toBe("READ_ONLY");
  expect(result.detail).toContain("submits a form");
  expect(browser.acts).toEqual([]);
  // The same action runs in a session that is not read-only; a plain click runs in both.
  const open = await run(new FakeBrowser(), [new Decision("CLICK", buy), new Decision("DONE")]);
  expect(open.outcome).toBe("GOAL_REPORTED");
  const plain = new FakeBrowser();
  const ok = await runAgent(
    plain,
    new FakePolicy([new Decision("CLICK", CLICK), new Decision("DONE")]),
    PLAN,
    recorder,
    undefined,
    {
      readOnly: { allow: [] },
    },
  );
  expect(ok.outcome).toBe("GOAL_REPORTED");
  expect(plain.acts).toEqual([["e2", null]]);
});
