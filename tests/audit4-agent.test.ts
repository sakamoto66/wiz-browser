/** Regressions for the fourth audit: agent loop, auxiliary LLM client and scans. No browser and no model calls. */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { Attempt } from "../src/agent/attempt.ts";
import { callAuxLlm, probeAuxModel } from "../src/agent/aux-client.ts";
import { runSectionScansWithAux } from "../src/agent/aux-luna.ts";
import { runAuxVisualDoneCheck } from "../src/agent/aux-visual.ts";
import { runAgent } from "../src/agent/loop.ts";
import { AgentState } from "../src/agent/state.ts";
import { VisionFallback } from "../src/agent/vision-fallback.ts";
import { Recorder } from "../src/core/metrics.ts";
import { type Action, type Page, StalePage } from "../src/core/types.ts";
import { home } from "../src/core/workspace.ts";

// biome-ignore lint/suspicious/noExplicitAny: the fakes give only the parts each case reads.
type Any = any;
const newRecorder = () => new Recorder(join(mkdtempSync(join(tmpdir(), "wiz-browser-audit4-")), "run.jsonl"));
const events = (recorder: Recorder): Any[] =>
  readFileSync(recorder.path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
const button = (node: number, label: string, extra: object = {}): Any => ({
  kind: "click",
  role: "button",
  node,
  label,
  ...extra,
});
const pageOf = (page: object): Page =>
  ({
    title: "T",
    text: "",
    url: "https://a.test/",
    w: 1280,
    h: 720,
    scroll: { y: 0, height: 720 },
    tabs: { count: 1, current: 1 },
    marker: JSON.stringify(page),
    actions: [],
    ...page,
  }) as Any;
const policy = (score: (action: Any) => number = () => 0, extra: object = {}): Any => ({
  name: "fake",
  calls: [],
  events: [],
  config: () => ({}),
  close: async () => {},
  perceive: vi.fn(async (req: Any) => ({
    goalDone: 0,
    hasBlocker: 0,
    scores: new Map(req.candidates.map((c: Any) => [c.key, score(c.raw)])),
    destructive: new Map(),
    fillValue: null,
    uploadFile: null,
    confidence: 1,
  })),
  ...extra,
});
const actor = (page: () => Page, act: (action: Any) => void, extra: object = {}): Any => ({
  observe: async () => page(),
  fresh: async () => true,
  act: async (action: Action) => act(action),
  ...extra,
});
const plan = (extra: object = {}): Any => ({ goal: "g", values: [], attempt: 1, ...extra });
const unchanged = (action: string): Any => ({
  step: 1,
  attempt: 1,
  kind: "click",
  operation: "CLICK",
  action,
  text: null,
  url: "https://a.test/",
  page_changed: false,
});

describe("presses", () => {
  test("a press that sent a request behind an alert is not made again", async () => {
    const pressed: string[] = [];
    let dialogs: string[] = [];
    const browser = actor(
      () => pageOf({ actions: [button(1, "Upvote")] }),
      (a) => {
        pressed.push(a.label);
        dialogs = ["Thanks!"];
      },
      { sentRequest: async () => true, takeDialogs: () => dialogs.splice(0) },
    );
    const result = await runAgent(
      browser,
      policy(() => 4),
      plan(),
      newRecorder(),
    );
    expect(pressed).toEqual(["Upvote"]);
    expect(result.outcome).toBe("STUCK");
  });

  test("a stale tab switch is not logged as the playbook step that ran", async () => {
    let tabs = { count: 1, current: 1 };
    const browser = actor(
      () =>
        pageOf({
          tabs,
          text: "x",
          actions: [button(1, "Open report"), { kind: "tab", tab: 2, id: "TAB_2", label: "Tab 2" }],
        }),
      (a) => {
        if (a.kind === "tab") throw new StalePage("gone", ["tabs"]);
        tabs = { count: 2, current: 1 };
      },
    );
    const history: Any[] = [];
    const steps = [
      { what: "open", action: "click", target: "Open report" },
      { what: "end", action: "stop", reason: "end" },
    ];
    await runAgent(browser, policy(), plan({ steps }), newRecorder(), undefined, { history });
    expect(history.filter((h) => h.kind === "stale").map((h) => h.action)).toEqual([
      expect.stringContaining('TAB "Tab 2" did not run'),
    ]);
  });
});

describe("playbook steps", () => {
  test("a select that already holds its value still follows its `next`", async () => {
    const pressed: string[] = [];
    const browser = actor(
      () =>
        pageOf({
          actions: [
            { kind: "select", node: 1, label: "Country → US", value: "us", current_value: "Japan" },
            button(2, "Change country"),
          ],
        }),
      (a) => pressed.push(a.label),
    );
    const steps = [
      { what: "country", action: "select", target: "Country", value: "Japan", next: "end" },
      { what: "change", action: "click", target: "Change country" },
      { what: "end", id: "end", action: "stop", reason: "end" },
    ];
    const result = await runAgent(browser, policy(), plan({ steps }), newRecorder());
    expect(result).toMatchObject({ outcome: "STOP_CONDITION", detail: "end" });
    expect(pressed).toEqual([]);
  });

  test("three stop steps that were each resumed are not three actions without a page change", async () => {
    const own = plan({ steps: [1, 2, 3, 4].map((n) => ({ what: `s${n}`, action: "stop", reason: `s${n}` })) });
    const history: Any[] = [];
    const seen: unknown[] = [];
    for (let cursor = 0; cursor < 4; cursor += 1) {
      own.step_cursor = cursor;
      const page = () => pageOf({ actions: [button(1, "Go")] });
      seen.push(
        (
          await runAgent(
            actor(page, () => {}),
            policy(),
            own,
            newRecorder(),
            undefined,
            { history },
          )
        ).detail,
      );
    }
    expect(seen).toEqual(["s1", "s2", "s3", "s4"]);
  });
});

describe("a continued run", () => {
  test("asks Jev again after the host answered a stuck run", async () => {
    const history = [unchanged("a"), unchanged("b"), unchanged("c")];
    const jev = policy();
    jev.perceive = vi.fn(async () => ({
      goalDone: 1,
      hasBlocker: 0,
      scores: new Map(),
      destructive: new Map(),
      fillValue: null,
      confidence: 1,
    }));
    const page = () => pageOf({ actions: [button(1, "Go")] });
    const result = await runAgent(
      actor(page, () => {}),
      jev,
      plan(),
      newRecorder(),
      undefined,
      {
        history,
        resumed: true,
      },
    );
    expect(jev.perceive).toHaveBeenCalledTimes(1);
    expect(result.outcome).toBe("GOAL_REPORTED");
  });
});

describe("auxiliary LLM", () => {
  beforeEach(() => {
    mkdirSync(home(), { recursive: true });
    writeFileSync(
      join(home(), "aux.json"),
      JSON.stringify({
        default: "m",
        default_vision: "m",
        models: { m: { protocol: "openai-chat", model: "m", api_key: "sk-secret", vision: true } },
      }),
    );
  });
  const answers = (body: BodyInit) => (async () => new Response(body, { status: 200 })) as typeof fetch;
  const chat = (text: string) => answers(JSON.stringify({ choices: [{ message: { content: text } }] }));

  test.each([
    ["a page that is not JSON", "<html>Sign in to the proxy</html>", /not JSON/],
    [
      "an error object",
      JSON.stringify({ error: { message: "no credits for sk-secret" } }),
      /no credits for \[REDACTED\]/,
    ],
  ])("%s with status 200 is an error, not an empty answer", async (_name, body, error) => {
    const recorder = newRecorder();
    expect(await callAuxLlm("aux_extract", "i", "t", recorder, { fetchFn: answers(body) })).toBeNull();
    expect(events(recorder).map((e) => [e.type, e.error])).toEqual([["aux_error", expect.stringMatching(error)]]);
    const probe = await probeAuxModel("m", { fetchFn: answers(body) });
    expect(probe).toMatchObject({ ok: false, error: expect.stringMatching(error) });
  });

  test("a timeout while the answer is read is an error, and an abort is thrown", async () => {
    const slow = (async (_url: string, init: RequestInit) =>
      new Response(
        new ReadableStream({
          start: (c) => init.signal?.addEventListener("abort", () => c.error(init.signal?.reason)),
        }),
        { status: 200 },
      )) as Any;
    const recorder = newRecorder();
    expect(await callAuxLlm("aux_extract", "i", "t", recorder, { fetchFn: slow, timeoutMs: 20 })).toBeNull();
    expect(events(recorder).map((e) => e.type)).toEqual(["aux_error"]);
    const stop = new AbortController();
    const call = callAuxLlm("aux_extract", "i", "t", recorder, { fetchFn: slow, signal: stop.signal });
    setTimeout(() => stop.abort(new Error("closing")), 20);
    await expect(call).rejects.toThrow("closing");
  });

  const attempt = (extra: object): Attempt =>
    new Attempt({
      browser: actor(
        () => pageOf({}),
        () => {},
        { screenshotJpeg: async () => "aa" },
      ),
      policy: policy(),
      plan: plan({ goal: "Delete the chart" }),
      recorder: newRecorder(),
      history: [],
      onChange: () => {},
      page: pageOf({}),
      decisions: 0,
      started: performance.now(),
      ...extra,
    });
  const doneCheck = (run: Attempt) =>
    runAuxVisualDoneCheck(run, new AgentState(), { vision: new VisionFallback(), readOnly: null }, true, 1, {
      fetchFn: chat('{"action":"answer","answer":"Deleted"}'),
    });

  test("a change made by an earlier call of the attempt counts for a completion claim", async () => {
    const sent = { ...unchanged("Delete"), page_changed: true, sent_request: true };
    expect(await doneCheck(attempt({ history: [sent] }))).toHaveProperty("candidateDone");
    expect(await doneCheck(attempt({ history: [{ ...sent, attempt: 2 }] }))).toEqual({ retry: true });
    expect(await doneCheck(attempt({ history: [unchanged("Delete")] }))).toEqual({ retry: true });
  });

  test("order rows cut to fit are not handed over as complete", async () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ key: `r${i}`, line: `Order ${i} ${"x".repeat(40)}` }));
    const scan = async (shown: object[]) => {
      const state = new AgentState();
      const browser = actor(
        () => pageOf({}),
        () => {},
        {
          evaluate: async (js: string) =>
            js.endsWith(".length") ? shown.length : js.includes(".map((tr)") ? shown : null,
        },
      );
      const run = attempt({ browser, plan: plan({ goal: "Sum my orders" }), aux: { aux: "off" } });
      await runSectionScansWithAux(run, state, browser, null, "https://a.test/orders", 1);
      return state.scannedSectionData;
    };
    expect(await scan(rows)).toContain("complete=false");
    expect(await scan(rows.slice(0, 3))).toContain("complete=true");
  });
});
