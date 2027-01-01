/** Regressions for the third audit (docs/research/consistency-audit-2026-12-31-3.md): agent loop, research and review. */

import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { CODEX_MCP_ENV_VARS } from "../research/batch/agents/codex/index.ts";
import { defaults } from "../research/batch/deps.ts";
import { runTask } from "../research/batch/local/runner.ts";
import { webarenaSource } from "../research/batch/tasks/webarena.ts";
import { collect } from "../research/progress/board.ts";
import { summarizeRunDir } from "../research/webarena/report.ts";
import { classifyPrRisk } from "../scripts/review/risk.ts";
import { collectDismissedFingerprints } from "../scripts/review/state.ts";
import { decideWithArbiter } from "../src/agent/arbiter.ts";
import { blurVerifyAfterFill } from "../src/agent/blur-verify.ts";
import { actionsIn } from "../src/agent/guards.ts";
import { runAgent } from "../src/agent/loop.ts";
import { AgentState } from "../src/agent/state.ts";
import { findUnfilledFormField } from "../src/agent/value-guard.ts";
import { Recorder } from "../src/core/metrics.ts";
import { type Action, MutationUncertain, type Page, StalePage } from "../src/core/types.ts";

// biome-ignore lint/suspicious/noExplicitAny: the fakes give only the parts each case reads.
type Any = any;
const temp = () => mkdtempSync(join(tmpdir(), "wiz-browser-audit3-"));
const recorder = () => new Recorder(join(temp(), "run.jsonl"));
const button = (node: number, label: string, extra: object = {}): Any => ({
  kind: "click",
  role: "button",
  node,
  label,
  ...extra,
});
const field = (node: number, label: string, value = "", extra: object = {}): Any => ({
  kind: "fill",
  role: "textbox",
  node,
  label,
  value,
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
  scoreNoul: async (_state: Record<string, unknown>, items: { key: string }[]) =>
    new Map(items.map((i) => [i.key, i.key === "commit_ok" ? 0.95 : 0])),
  perceive: async (req: Any) => ({
    goalDone: 0,
    hasBlocker: 0,
    scores: new Map(req.candidates.map((c: Any) => [c.key, score(c.raw)])),
    destructive: new Map(),
    fillValue: null,
    uploadFile: null,
    confidence: 1,
  }),
  ...extra,
});
const actor = (page: () => Page, act: (action: Any) => void, extra: object = {}): Any => ({
  observe: async () => page(),
  fresh: async () => true,
  act: async (action: Action) => act(action),
  ...extra,
});
const seesIcon = {
  locateBox: async () => ({ visible: 0.9, confidence: 0.9, box: { top: 0.1, bottom: 0.2, left: 0.1, right: 0.2 } }),
};
const vision = (label: string) => ({
  screenshotJpeg: async () => "aa",
  inspectPoint: async () => ({ label, change: null, tag: "div" }),
});
const plan = (extra: object = {}): Any => ({ goal: "g", values: [], attempt: 1, ...extra });

describe("playbook step that ran", () => {
  const steps = [
    { what: "order", action: "click", target: "Place order" },
    { what: "check", action: "checkpoint", expect: ["text:Thank you"] },
  ];

  test("is not pressed again after a stop_if matched behind it", async () => {
    const pressed: string[] = [];
    let text = "cart";
    const browser = actor(
      () => pageOf({ text, actions: [button(1, "Place order"), button(2, "Other")] }),
      (a) => {
        pressed.push(a.label);
        text = "Processing";
      },
    );
    const own = plan({ playbook_kind: "workflow", steps, stop_if: [{ when: ["text:Processing"], reason: "busy" }] });
    const history: Any[] = [];
    const first = await runAgent(browser, policy(), own, recorder(), undefined, { history });
    expect(first.outcome).toBe("STOP_CONDITION");
    text = "cart";
    await runAgent(browser, policy(), own, recorder(), undefined, { history });
    expect(pressed).toEqual(["Place order"]);
  });

  test("is not pressed again when the switch to its new tab is stale", async () => {
    const pressed: string[] = [];
    let [tabs, stale] = [1, true];
    const browser = actor(
      () =>
        pageOf({
          text: `tabs ${tabs}`,
          tabs: { count: tabs, current: 1 },
          actions: [
            button(1, "Place order"),
            ...(tabs > 1 ? [{ kind: "tab", tab: tabs, id: "TAB_2", label: "New tab" }] : []),
          ],
        }),
      (a) => {
        if (a.kind === "tab" && stale) {
          stale = false;
          throw new StalePage("Page changed", ["marker"]);
        }
        pressed.push(a.label);
        if (a.kind === "click") tabs += 1;
      },
    );
    await runAgent(browser, policy(), plan({ playbook_kind: "workflow", steps }), recorder());
    expect(pressed.filter((label) => label === "Place order")).toHaveLength(1);
  });
});

test("a branch that takes the other path leaves no failed check behind", async () => {
  const page = pageOf({ text: "Thank you" });
  const steps = [
    { what: "coupon?", action: "branch", when: ["text:Coupon"], then_goto: "$stop", else_goto: "end" },
    { id: "end", what: "check", action: "checkpoint", expect: ["text:Thank you"] },
  ];
  const own = plan({ playbook_kind: "workflow", steps });
  const result = await runAgent(
    actor(
      () => page,
      () => {},
    ),
    policy(),
    own,
    recorder(),
  );
  expect(result.outcome).toBe("GOAL_REPORTED");
  expect(result.check_items?.map((item) => item.verdict)).toEqual(["PASS"]);
});

test("a stop step's reason is masked in the run log", async () => {
  const log = join(temp(), "run.jsonl");
  const steps = [{ what: "end", action: "stop", reason: "Booked for Taro Yamada" }];
  const own = plan({ playbook_kind: "workflow", steps, values: [{ label: "Name", value: "Taro Yamada" }] });
  const browser = actor(
    () => pageOf({}),
    () => {},
  );
  await runAgent(browser, policy(), own, new Recorder(log));
  const stop = readFileSync(log, "utf8")
    .split("\n")
    .find((line) => line.includes("stop_step"));
  expect(stop).toContain("{Name}");
  expect(stop).not.toContain("Taro");
});

describe("a press Vision makes", () => {
  test("ends the run as UNCERTAIN when it is interrupted during stuck recovery", async () => {
    const pressed: string[] = [];
    const page = pageOf({ text: "x", actions: [button(1, "Foo"), button(2, "Bar"), button(3, "Baz")] });
    const browser = actor(
      () => page,
      (a) => {
        pressed.push(a.label);
        if (a.kind === "click_box") throw new MutationUncertain("click_box was interrupted");
      },
      vision("Icon"),
    );
    const jev = policy((raw) => (pressed.includes(raw.label) ? 0 : 3), seesIcon);
    expect((await runAgent(browser, jev, plan(), recorder())).outcome).toBe("UNCERTAIN");
  });

  test("is not repeated after a silent request, and its download is kept", async () => {
    const pressed: string[] = [];
    let files: Any[] = [];
    const page = pageOf({ text: "x", actions: [button(1, "Other")] });
    const browser = actor(
      () => page,
      (a) => {
        pressed.push(a.label);
        files = [{ name: "r.pdf", path: "/x", bytes: 1 }];
      },
      { ...vision("Like"), sentRequest: async () => true, takeDownloads: () => files.splice(0) },
    );
    const result = await runAgent(
      browser,
      policy(() => 0, seesIcon),
      plan(),
      recorder(),
    );
    expect(pressed).toEqual(["Like"]);
    expect(result.downloads).toHaveLength(1);
  });
});

test("a field the observation masks is not taken for one that reverted", async () => {
  const name = field(1, "Passenger name");
  const page = pageOf({ actions: [{ ...name, value: "<redacted>" }] });
  const browser = { observe: async () => page, evaluate: async () => "blurred" };
  expect((await blurVerifyAfterFill(browser, name, "Taro", 1)).reverted).toBe(false);
  const reverted = { ...browser, observe: async () => pageOf({ actions: [{ ...name, value: "" }] }) };
  expect((await blurVerifyAfterFill(reverted, name, "Taro", 1)).reverted).toBe(true);
});

const FACTS: Any = {
  activeDialog: false,
  signInGate: false,
  unseenCanvases: 0,
  unseenFrames: 0,
  tabsCount: 1,
  offscreenBelowPx: 0,
  disabledSubmitWithScroll: false,
  scrollRegions: [],
  unsubmittedSearch: false,
  revertedOnBlurFields: [],
};
const decide = (goal: string, label: string, goalDone: number, facts: object = {}) => {
  const raw = button(1, label);
  const candidate: Any = { key: "A1", sig: `click:${label}`, summary: label, raw };
  const perception: Any = { goalDone, hasBlocker: 0, scores: new Map([["A1", 3]]), destructive: new Map() };
  return decideWithArbiter(perception, { ...FACTS, ...facts }, [candidate], new AgentState(), plan({ goal }), {
    doNotSubmit: /送信しない/.test(goal),
    pageUrl: "https://a.test/",
  });
};

test("a goal that says 送信しない keeps 送信 from being pressed", () => {
  expect(decide("フォームを入力する。送信しない", "送信", 0).kind).not.toBe("act");
  expect(decide("フォームを入力して送信する", "送信", 0).kind).toBe("act");
});

test("a reviews tab holds back completion only when the goal reads reviews", () => {
  expect(decide("Write a review for the mug", "Submit Review", 0.98, { needsReviewsTab: true }).kind).toBe("done");
  expect(decide("Summarize the reviews of the mug", "Next", 0.98, { needsReviewsTab: true }).kind).not.toBe("done");
});

test("form readiness does not type a value again that a select or a reformatted field already holds", () => {
  const region = "main/form";
  const submit = button(9, "Submit", { change: "form", region });
  const check = (actions: Any[], values: Any[]) =>
    findUnfilledFormField(
      pageOf({ actions: [...actions.map((a) => ({ region, ...a })), submit] }),
      "g",
      values,
      submit,
    );
  const country = { kind: "select", node: 1, label: "Country → Japan", current_value: "Japan" };
  expect(check([country, field(2, "Country code")], [{ label: "Country", value: "Japan" }])).toBeNull();
  const date = [{ label: "Date", value: "2026-08-01" }];
  expect(check([field(1, "Date", "08/01/2026"), field(2, "Date of birth")], date)).toBeNull();
  expect(check([field(1, "Date")], date)?.suggestedValue).toBe("2026-08-01");
});

test("a stop rule's note is not an executed action", () => {
  const entry = (kind: string): Any => ({ kind, attempt: 1, page_changed: true });
  expect(actionsIn([entry("click"), entry("stop_if")], 1)).toHaveLength(1);
});

test("a run that never launched does not take the result of the run before it", async () => {
  const out = temp();
  mkdirSync(join(out, "7"));
  writeFileSync(join(out, "7", "wiz-browser.jsonl"), `${JSON.stringify({ type: "run_end", status: "done" })}\n`);
  const log = join(out, "webarena_7-1.ndjson");
  const text = '{"task_type":"RETRIEVE","status":"SUCCESS","retrieved_data":["OLD"]}';
  writeFileSync(
    log,
    [
      { params: { update: { sessionUpdate: "agent_message_chunk", messageId: "m", content: { text } } } },
      { result: { stopReason: "end_turn", usage: { totalTokens: 999 } } },
    ]
      .map((line) => `${JSON.stringify(line)}\n`)
      .join(""),
  );
  const deps: Any = {
    env: {},
    now: () => 0,
    webarenaTask: () => ({
      intent: "x",
      startUrls: ["http://x"],
      dataset: "d",
      config: null,
      responseFile: "agent_response.json",
    }),
  };
  const job: Any = { ...webarenaSource.parse("7", new Set(["7"]), {} as Any), n: 1 };
  await webarenaSource.load?.(job, deps);
  const adapter: Any = {
    name: "opencode",
    launch: () => {
      throw new Error("opencode is not on PATH");
    },
  };
  const options: Any = { out, playbooks: { arm: "off" }, full: false, model: "m" };
  const row: Any = await runTask(job, webarenaSource, join(out, "home"), log, options, adapter, deps);
  expect(row).toMatchObject({ end_reason: "launch_failed", status: null, answered: false, usage: null });
});

test("a WebArena rerun in the same log is shown as running", () => {
  const root = temp();
  const dir = join(root, "runs", "webarena", "arm", "7");
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const add = (event: object) => appendFileSync(join(dir, "wiz-browser.jsonl"), `${JSON.stringify(event)}\n`);
  const started = (at: number) => ({ type: "run_start", task: "webarena_7", started_at: new Date(at).toISOString() });
  const look = (logs: Any) =>
    collect({ roots: [root], origin: now - 120_000, plan: null } as Any, logs, now, new Set());
  add(started(now - 60_000));
  add({ type: "run_end", status: "done", attempts: 1, elapsed_ms: 1000 });
  const logs = new Map();
  expect(look(logs).runs[0].state).toBe("done");
  add(started(now));
  expect(look(logs).runs[0].state).toBe("running");
});

test("the WebArena report counts a task that failed before its folder was made", () => {
  const out = temp();
  mkdirSync(join(out, "1"));
  writeFileSync(join(out, "1", "eval_result.json"), '{"score":1,"status":"success"}');
  writeFileSync(join(out, "results.jsonl"), '{"task":"webarena_1"}\n{"task":"webarena_2"}\n');
  const config: Any = {
    trace_file_name: "network.har",
    agent_response_file_name: "agent_response.json",
    eval_result_file_name: "eval_result.json",
  };
  expect(summarizeRunDir(out, config)).toMatchObject({ total: 2, evaluated: 1, unevaluated: 1, success: 1 });
});

test("the pre-commit hook is a high-risk path", () => {
  const files: Any = [{ path: ".githooks/pre-commit", status: "modified", additions: 1, deletions: 6 }];
  expect(classifyPrRisk({ author: "sakamoto66", files }).risk).toBe("high");
});

test("only people with a role in the repository dismiss a finding", () => {
  const comment = (author_association: string) => ({ body: "[wontfix] security:a.ts:x", author_association });
  expect(collectDismissedFingerprints([comment("NONE"), comment("CONTRIBUTOR")])).toEqual([]);
  expect(collectDismissedFingerprints([comment("OWNER")])).toEqual(["security:a.ts:x"]);
});

test("codex runs get the caller's aux and page extract settings, as the other hosts do", () => {
  const source = readFileSync("research/batch/acpx.ts", "utf8");
  const kept = [...source.matchAll(/^ {4}"(WIZ_BROWSER_\w+)",$/gm)].map((match) => match[1]);
  expect(kept).toContain("WIZ_BROWSER_AUX");
  expect(CODEX_MCP_ENV_VARS).toEqual(expect.arrayContaining(kept));
});

test("tests cannot open a cloud session or a tunnel by accident", () => {
  expect(() => defaults.launchCloud?.("x")).toThrow(/never start/);
  expect(() => defaults.openCollector?.("x")).toThrow(/never start/);
});
