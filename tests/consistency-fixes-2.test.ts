/** Regressions found by the second audit of the code against its documents. No browser and no model calls. */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { isAutofixCommitMessage } from "../scripts/review/state.ts";
import { generateValueWithAuxLuna } from "../src/agent/aux-luna.ts";
import { type Actor, Budget, runAgent } from "../src/agent/index.ts";
import { findStepTargets } from "../src/agent/playbook-step-helpers.ts";
import { Browser } from "../src/browser/index.ts";
import { deps } from "../src/commands/context.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Action, Page, PerceptionRequest, Policy } from "../src/core/types.ts";
import * as engines from "../src/engines/index.ts";
import { remoteEngine } from "../src/engines/remote.ts";
import { executeDo } from "../src/service/do.ts";
import { executePlaybook } from "../src/service/playbook.ts";
import { runSessionOp } from "../src/service/session-ops.ts";
import { SiteMemory } from "../src/storage/memory.ts";
import { distillFromHistory } from "../src/storage/playbook/distill-history.ts";
import { parseSteps, parseStopIf } from "../src/storage/playbook/steps.ts";
import { brokenPlaybooks, playbooksFor } from "../src/storage/playbook.ts";
import * as session from "../src/storage/session.ts";
import { tmpPath } from "./helpers.ts";

test("a playbook target never matches a control without a label", () => {
  const actions = [
    { kind: "click", node: 1, label: "" },
    { kind: "fill", node: 2, label: " " },
    { kind: "select", node: 3, label: "" },
  ] as Action[];
  for (const action of ["click", "fill", "select"] as const) {
    expect(findStepTargets(actions, { what: "step", actor: "agent", action, target: "Add to cart" })).toEqual([]);
  }
});

async function visionRun(goal: string, label: string): Promise<Action[]> {
  const acted: Action[] = [];
  const page = {
    url: "https://shop.test/checkout",
    title: "Checkout",
    text: "Order form",
    marker: ["Order form"],
    w: 1000,
    h: 500,
    status: { kind: "ready", unseen: { canvases: 1, frames: 0, objects: 0 } },
    actions: [],
  } as unknown as Page;
  const browser: Actor = {
    observe: async () => page,
    fresh: async () => true,
    act: async (action) => {
      acted.push(action);
    },
    screenshotJpeg: async () => "FAKE_JPEG",
    inspectPoint: async () => ({ tag: "button", role: "button", label, change: "form" }),
  };
  const policy: Policy = {
    name: "stub",
    calls: [],
    config: () => ({ chooser: "stub" }),
    perceive: async (req: PerceptionRequest) => ({
      goalDone: 0,
      hasBlocker: 0,
      scores: new Map(req.candidates.map((c) => [c.key, 0])),
      destructive: new Map(),
      fillValue: null,
      confidence: 0.9,
    }),
    locateBox: async () => ({ visible: 0.95, box: { top: 0.5, bottom: 0.6, left: 0.5, right: 0.6 }, confidence: 0.9 }),
  };
  const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
  await runAgent(browser, policy, { goal, values: [] }, recorder, new Budget());
  recorder.close();
  return acted;
}

test("vision does not press a submit button when the goal says not to submit", async () => {
  expect(await visionRun("Fill in the form but do not submit it", "Submit")).toEqual([]);
  expect(await visionRun("フォームに入力する。送信しない", "送信する")).toEqual([]);
  expect(await visionRun("Submit the form", "Submit")).not.toEqual([]);
});

test("the auxiliary model is never asked for a password labelled in Japanese", async () => {
  vi.stubEnv("WIZ_BROWSER_HOME", tmpPath());
  const model = { protocol: "openai-chat", model: "m", api_key: "$" + "{OPENAI_API_KEY}" };
  writeFileSync(
    join(process.env.WIZ_BROWSER_HOME ?? "", "aux.json"),
    JSON.stringify({ default: "m", models: { m: model } }),
  );
  vi.stubEnv("OPENAI_API_KEY", "test-key");
  const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
  const fetchFn = vi.fn(async () => {
    throw new Error("called");
  });
  const ask = (label: string) =>
    generateValueWithAuxLuna("hunter2", "https://shop.test/", "", { kind: "fill", label } as Action, recorder, {
      fetchFn,
    }).catch(() => null);
  expect(await ask("パスワード")).toBeNull();
  expect(fetchFn).not.toHaveBeenCalled();
  await ask("Name");
  expect(fetchFn).toHaveBeenCalled();
  recorder.close();
});

function userPlaybook(name: string, body: string): void {
  const dir = join(process.env.WIZ_BROWSER_HOME ?? "", "playbooks", "shop");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.toml`), body);
}

test("a playbook left out for a bad value is reported with the reason", () => {
  vi.stubEnv("WIZ_BROWSER_HOME", tmpPath());
  userPlaybook("fallback", 'fallback = "maybe"\n');
  userPlaybook("wait", "wait_ms = 20000\n");
  const broken = brokenPlaybooks().join("\n");
  expect(broken).toMatch(/fallback\.toml \(fallback must be/);
  expect(broken).toMatch(/wait\.toml \(wait_ms must be/);
});

test("a condition written as one string is kept", () => {
  expect(parseSteps([{ what: "Check", action: "checkpoint", expect: "text:Thanks" }])[0]?.expect).toEqual([
    "text:Thanks",
  ]);
  expect(parseStopIf([{ when: "text:Error" }])[0]?.when).toEqual(["text:Error"]);
});

test("a default port in `domains` still matches the address", () => {
  vi.stubEnv("WIZ_BROWSER_HOME", tmpPath());
  userPlaybook("order", 'status = "approved"\ndomains = ["shop.example:443", "dev.example:8443"]\n');
  expect(playbooksFor("https://shop.example/a").map((p) => p.id)).toEqual(["shop/order"]);
  expect(playbooksFor("https://dev.example/a")).toEqual([]);
});

test("a refused approval keeps the candidate lesson", async () => {
  vi.stubEnv("WIZ_BROWSER_HOME", tmpPath());
  const page = join(tmpPath(), "form.html");
  writeFileSync(page, "<html></html>");
  const url = `file://${page}`;
  const lesson = "The date field takes YYYY/MM/DD";
  vi.spyOn(SiteMemory.prototype, "candidates").mockReturnValue([lesson]);
  const drop = vi.spyOn(SiteMemory.prototype, "dropLesson");
  await expect(executePlaybook({ action: "approve", lesson, url, scope: "user" })).rejects.toThrow(/scope "user"/);
  expect(drop).not.toHaveBeenCalled();
});

test("the run log names a typed value in the goal by its label", async () => {
  vi.stubEnv("WIZ_BROWSER_HOME", tmpPath());
  vi.stubEnv("TYPESAFE_API_KEY", "not-used");
  const log = join(tmpPath(), "run.jsonl");
  const page = { url: "https://shop.test/", title: "Shop", text: "Search", w: 1280, h: 720, actions: [] };
  const start = deps.startChrome;
  deps.startChrome = (async () => ({ pid: 1, port: 1, engine: "chrome" })) as never;
  vi.spyOn(session, "stopChrome").mockResolvedValue(undefined as never);
  let observed = 0;
  const attach = async () => ({
    observe: async () => {
      observed += 1;
      if (observed > 1) throw new Error("stop after run_start");
      return page;
    },
    close: async () => {},
  });
  vi.spyOn(engines, "engineFor").mockReturnValue({ ...engines.engineFor("chrome"), attach } as never);
  try {
    const input = { session: "mask-goal", url: page.url, goal: "Search for Tokyo hotels", values: { city: "Tokyo" } };
    await executeDo(input, { log }).catch(() => {});
  } finally {
    deps.startChrome = start;
    vi.restoreAllMocks();
  }
  const events = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(events.find((e) => e.type === "run_start")?.goal).toBe("Search for {city} hotels");
});

test("a draft's title uses the parameter its fill step uses", () => {
  const spec = distillFromHistory({
    id: "shop/search",
    title: "Search for {City name} hotels",
    startUrl: "https://shop.test/",
    history: [{ attempt: 1, kind: "fill", action: "City name" }] as never,
    valueLabels: ["City name"],
  });
  expect(spec.title).toBe("Search for {city_name} hotels");
  expect(spec.step_specs?.[0]?.value).toBe("{city_name}");
});

test("an operation aborted before its turn does not run", async () => {
  const parent = new AbortController();
  parent.abort(new Error("shutdown"));
  const body = vi.fn(async () => {});
  await expect(runSessionOp("aborted-early", body, parent.signal)).rejects.toThrow("shutdown");
  expect(body).not.toHaveBeenCalled();
});

test("a browser an API started reports the pages that close", async () => {
  const open = vi.spyOn(Browser, "open").mockResolvedValue({} as never);
  const onPageClosed = () => {};
  const create = { url: "http://api.test/session" };
  const engine = remoteEngine("cloud", { session: { create, url_from: "cdp", id_from: "id" } } as never);
  await engine.attach({ cdp: "ws://x.test/" } as never, null, null, () => {}, onPageClosed);
  expect(open.mock.calls[0]?.[1]).toMatchObject({ onPageClosed });
  open.mockRestore();
});

test("quoting the autofix tag in a commit body does not skip the review", () => {
  expect(isAutofixCommitMessage("docs: explain it\n\nCommits tagged [ai-autofix] are skipped.")).toBe(false);
  expect(isAutofixCommitMessage("fix: [ai-autofix] handle null")).toBe(true);
  expect(isAutofixCommitMessage("fix(ai-autofix): x\n\nAI-Autofix: true")).toBe(true);
});
