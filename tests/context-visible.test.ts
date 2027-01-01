/** Tests for zone routing (>34 candidates), policy.events flushing, and whole_urls tracking on same-URL notes. */

import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { type Actor, Budget, runAgent } from "../src/agent/index.ts";
import { OK } from "../src/commands/context.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Action, Page, PerceptionRequest, PerceptionResult, Policy } from "../src/core/types.ts";
import * as engines from "../src/engines/index.ts";
import { type Fetch, JevPolicy } from "../src/policies/jev.ts";
import * as session from "../src/storage/session.ts";
import { command, readEvents, tmpPath } from "./helpers.ts";

afterEach(() => {
  session.use();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function makeClickActions(nodes: number[], prefix = "Item", extra: Partial<Action> = {}): Action[] {
  return nodes.map((node, idx) => ({
    id: `e${node}`,
    kind: "click",
    node,
    role: "button",
    label: `${prefix} ${idx + 1}`,
    ...extra,
  }));
}

test("when usable controls exceed 34, Stage-1 scoreZones routes candidates before perceive", async () => {
  vi.stubEnv("TYPESAFE_API_KEY", "test");
  const actions: Action[] = [
    ...makeClickActions(
      Array.from({ length: 30 }, (_, i) => i + 1),
      "Product",
      { role: "link" },
    ),
    { id: "s1", kind: "click", node: 40, role: "button", label: "Set Ascending Direction" },
    ...makeClickActions(
      Array.from({ length: 10 }, (_, i) => i + 50),
      "Footer link",
      { region: "footer", role: "link" },
    ),
  ];
  const page: Page = { url: "http://local/v", title: "V", text: "Catalog", actions };
  const sentPurposes: string[] = [];
  const fetch: Fetch = async (_url, init) => {
    const req = JSON.parse(init.body);
    if (Object.keys(req.questions).some((k) => k.startsWith("z_"))) {
      sentPurposes.push("score_zones");
      const answers: Record<string, unknown> = {};
      for (const k of Object.keys(req.questions)) {
        answers[k] = { score: k === "z_TOOLBAR_SORT" ? 4 : 1, confidence: 0.9 };
      }
      return { status: 200, json: async () => ({ model: "jev-test", answers }) };
    }
    sentPurposes.push("perceive");
    const answers: Record<string, unknown> = {
      goal_done: { noul: 0.95 },
      has_blocker: { noul: 0.01 },
    };
    for (const k of Object.keys(req.questions)) {
      if (k.startsWith("sc_")) answers[k] = { score: 0, confidence: 0.9 };
    }
    return { status: 200, json: async () => ({ model: "jev-test", answers }) };
  };

  const policy = new JevPolicy({ fetch });
  const browser: Actor = {
    observe: async () => page,
    fresh: async () => true,
    act: async () => {},
  };
  const logPath = join(tmpPath(), "zone.jsonl");
  const recorder = new Recorder(logPath);
  const res = await runAgent(browser, policy, { goal: "Open catalog", values: [] }, recorder, new Budget());
  recorder.close();

  expect(res.outcome).toBe("GOAL_REPORTED");
  expect(sentPurposes).toEqual(["score_zones", "perceive"]);
  const zoneEvent = readEvents(logPath).find((e) => e.type === "zone_route");
  expect(zoneEvent).toMatchObject({ type: "zone_route", total_usable: 41, selected: 34, routed: true });
});

test("runAgent flushes policy.events into the recorder log", async () => {
  const dir = tmpPath();
  const logPath = join(dir, "run.jsonl");
  const recorder = new Recorder(logPath);
  const click: Action = { id: "e1", kind: "click", node: 1, role: "button", label: "Submit" };
  const page: Page = { url: "http://local/page", title: "Page", text: "Page", actions: [click] };
  let acted = false;
  const browser: Actor = {
    observe: async () => (acted ? { ...page, text: "Done" } : page),
    fresh: async () => true,
    act: async () => {
      acted = true;
    },
  };
  let step = 0;
  const policy: Policy = {
    name: "fake",
    calls: [],
    events: [],
    config: () => ({}),
    async perceive(req: PerceptionRequest): Promise<PerceptionResult> {
      step += 1;
      policy.events?.push({
        type: "custom_probe",
        fields: { step, candidate_count: req.candidates.length },
      });
      const scores = new Map(req.candidates.map((c) => [c.key, step === 1 ? 4 : 0]));
      return {
        goalDone: step === 1 ? 0 : 0.95,
        hasBlocker: 0,
        scores,
        destructive: new Map(),
        fillValue: null,
        confidence: 0.95,
      };
    },
  };

  const result = await runAgent(browser, policy, { goal: "g", values: [] }, recorder, new Budget());
  recorder.close();

  expect(result.outcome).toBe("GOAL_REPORTED");
  const events = readEvents(logPath).filter((e) => e.type === "custom_probe");
  expect(events).toHaveLength(2);
  expect(events[0]).toMatchObject({ type: "custom_probe", attempt: 1, step: 1, candidate_count: 1 });
  expect(events[1]).toMatchObject({ type: "custom_probe", attempt: 1, step: 2, candidate_count: 1 });
});

test("do --note on the same URL records state.page.url in plan.whole_urls, while --restart and --url do not", async () => {
  const home = tmpPath();
  vi.stubEnv("WIZ_BROWSER_HOME", home);
  vi.stubEnv("TYPESAFE_API_KEY", "test");
  const { deps } = await import("../src/commands/context.ts");
  deps.policy = () =>
    ({
      name: "stub",
      calls: [],
      config: () => ({ chooser: "stub" }),
      perceive: async () => ({
        goalDone: 1,
        hasBlocker: 0,
        scores: new Map(),
        destructive: new Map(),
        fillValue: null,
        confidence: 1,
      }),
    }) as never;

  const realChrome = engines.engineFor("chrome");
  vi.spyOn(engines, "engineFor").mockReturnValue({
    ...realChrome,
    attach: async (_state, url) =>
      ({
        observe: async () => ({ url: url ?? "http://local/items", title: "Page", text: "Page", actions: [] }),
        fresh: async () => true,
        close: async () => {},
      }) as never,
  });

  const seedSession = (id: string, pageUrl: string): string => {
    const logPath = join(home, `${id}.jsonl`);
    const state: session.State = {
      id,
      state_version: session.STATE_VERSION,
      engine: "chrome",
      start_url: "http://local/start",
      page: { url: pageUrl, title: "Current", text: "Current", actions: [] },
      plan: { goal: "g", values: [], notes: [], attempt: 1 },
      history: [],
      decisions: 1,
      max_attempts: 5,
      max_actions: 30,
      max_decisions: 60,
      log: logPath,
    };
    session.use(id);
    session.save(state);
    return id;
  };

  // 1. Same-URL note (no --url, no --restart) adds state.page.url to plan.whole_urls.
  const sameId = seedSession("same", "http://local/items");
  const sameRes = await command("do", "--id", sameId, "--note", "chose wrong item in view");
  expect(sameRes.code).toBe(OK);
  session.use(sameId);
  expect(session.load()?.plan.whole_urls).toEqual(["http://local/items"]);

  // 2. --restart and --url navigate away, so they do not add state.page.url to plan.whole_urls.
  const restartId = seedSession("restart", "http://local/items");
  const restartRes = await command("do", "--id", restartId, "--note", "start over", "--restart");
  expect(restartRes.code).toBe(OK);
  session.use(restartId);
  expect(session.load()?.plan.whole_urls).toBeUndefined();

  const urlId = seedSession("navurl", "http://local/items");
  const urlRes = await command("do", "--id", urlId, "--note", "other route", "--url", "http://local/other");
  expect(urlRes.code).toBe(OK);
  session.use(urlId);
  expect(session.load()?.plan.whole_urls).toBeUndefined();
});
