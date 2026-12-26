/** A later call on the same plan does not make the press a list scan already made. */

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test } from "vitest";
import { runAgent } from "../../src/agent/index.ts";
import { Browser } from "../../src/browser/index.ts";
import { Recorder } from "../../src/core/metrics.ts";
import type { Plan } from "../../src/core/types.ts";
import { ScriptedPolicy } from "../../src/policies/scripted.ts";
import { applySessionUpdates } from "../../src/service/do-session.ts";
import type { State } from "../../src/storage/state.ts";
import { ROOT, tmpPath } from "../helpers.ts";

let browser: Browser | null = null;

afterEach(async () => {
  await browser?.close();
  browser = null;
});

test("a second call does not press the lowest-price button again", async () => {
  browser = await Browser.open(pathToFileURL(join(ROOT, "tasks", "fixtures", "plans.html")).href);
  await browser.evaluate(
    "window.__presses = 0; document.addEventListener('click', (e) => { if (/^Choose/.test(e.target.textContent)) window.__presses++; }, true)",
  );
  const plan: Plan = { goal: "Choose the plan with the lowest monthly price.", values: [] };
  const recorder = new Recorder(join(tmpPath(), "scan.jsonl"));
  for (let call = 0; call < 2; call++) await runAgent(browser, new ScriptedPolicy([], ["cheapest"]), plan, recorder);
  expect(await browser.evaluate("window.__presses")).toBe(1);
}, 60_000);

test("a restart or another address lets the scan run again", () => {
  const state = (): State =>
    ({
      plan: { goal: "g", values: [], scanned: ["lowest_price\ng"] },
      page: { url: "a" },
      max_attempts: 3,
    }) as unknown as State;
  const same = state();
  applySessionUpdates(same, { session: "s", url: "a" });
  expect(same.plan.scanned).toHaveLength(1);
  for (const input of [{ restart: true }, { url: "b" }]) {
    const changed = state();
    applySessionUpdates(changed, { session: "s", ...input });
    expect(changed.plan.scanned).toBeUndefined();
  }
});
