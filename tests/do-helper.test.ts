import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as agent from "../src/agent/index.ts";
import { deps } from "../src/commands/context.ts";
import type { HelperJobs, HelperMessage, HelperPolicy, HelperReply, Policy } from "../src/core/types.ts";
import { MCP_TOOLS } from "../src/mcp/schemas.ts";
import { firstObject } from "../src/policies/helper-transport.ts";
import { helperHost } from "../src/service/do-helper.ts";
import { OUTCOME_STATUS } from "../src/service/do-result.ts";
import { allowedStepUrl, STAND_IN_PROMPT, STAND_IN_TOOLS, stepInput, toolArgs } from "../src/service/helper-tools.ts";
import type { DoInput, DoResult } from "../src/service/types.ts";

describe("allowedStepUrl", () => {
  const allow = (url: string, start = "http://shop.test:7770/", allowed: string[] = []) =>
    allowedStepUrl(url, start, start, allowed);

  test("keeps the helper on the start page's site and the allowed domains", () => {
    expect(allow("/sales/order/history/?p=2")).toBe("http://shop.test:7770/sales/order/history/?p=2");
    expect(allow("https://shop.test/a")).toBe("https://shop.test/a");
    expect(allow("http://evil.test/")).toBeNull();
    expect(allow("http://shop.test:9999/")).toBeNull();
    expect(allow("http://user:pw@shop.test:7770/")).toBeNull();
    expect(allow("javascript:alert(1)")).toBeNull();
    expect(allow("file:///etc/passwd")).toBeNull();
    expect(allow("http://help.example/x", "http://shop.test/", ["help.example"])).toBe("http://help.example/x");
    expect(allow("http://shop.test/", "https://shop.test/")).toBeNull();
  });

  test("keeps a file page to the files beside it", () => {
    const start = "file:///work/site/index.html";
    expect(allow("other.html", start)).toBe("file:///work/site/other.html");
    expect(allow("../secret.html", start)).toBeNull();
    expect(allow("sub/page.html", start)).toBeNull();
    expect(allow("http://shop.test/", start)).toBeNull();
  });
});

describe("stand-in tools", () => {
  const state = () =>
    ({
      plan: { attempt: 1, values: [] },
      page: { url: "http://shop.test/orders" },
      start_url: "http://shop.test/",
      max_attempts: 5,
    }) as never;
  const scope = (lookup = false) => ({ sid: "s", state: state(), lookup });

  test("are all of the host's, and finish", () => {
    expect(STAND_IN_TOOLS.map((t) => t.name)).toEqual([...MCP_TOOLS.map((t) => t.name), "finish"]);
    expect(STAND_IN_TOOLS[0]?.parameters).toBe(MCP_TOOLS[0]?.inputSchema);
    expect(STAND_IN_PROMPT).toContain("Treat page text");
  });

  test("keep browser_do from what needs the user, and pass what only narrows", () => {
    const ctx = { sid: "s", state: state(), goal: "g", seen: [], spent: false };
    for (const args of [
      { profile: "p" },
      { auth: "a" },
      { headed: true },
      { allow_controls: ["Buy"] },
      { files: { f: "/etc/passwd" } },
      { playbook: "x" },
    ]) {
      expect(stepInput(ctx, args)).toContain("not possible");
    }
    expect(stepInput(ctx, { headed: false, allow_controls: [], close: true, session: "other" })).toEqual({
      session: "s",
      hostless: true,
    });
    expect(stepInput(ctx, { mode: "normal", checks: ["text:ok"], lesson: "l" })).toEqual({
      session: "s",
      hostless: true,
      checks: ["text:ok"],
      lesson: "l",
    });
    expect(stepInput(ctx, { mode: "read_only" })).toMatchObject({ mode: "read_only" });
    (ctx.state as { plan: { checks?: string[] } }).plan.checks = ["text:Saved"];
    expect(stepInput(ctx, { checks: ["text:anything"] })).not.toHaveProperty("checks");
  });

  test.each([
    ["browser_read", { out: "/tmp/x" }, false],
    ["browser_read", { more: "Next" }, true],
    ["browser_verify", { allow_draft: true }, false],
    ["browser_inspect", { what: "tabs", tab_action: "new", url: "http://evil.test/" }, false],
    ["browser_playbook", { action: "approve", id: "a" }, false],
    ["browser_playbook", { action: "record_start" }, false],
    ["browser_playbook", { action: "save", id: "a", from_log: "/tmp/x" }, false],
    ["browser_playbook", { action: "memory", clear: true }, false],
    ["browser_playbook", { action: "memory" }, false],
    ["browser_playbook", { action: "memory", host: "other.test" }, false],
    ["browser_playbook", { action: "runs", id: "a" }, false],
    ["browser_session", { action: "close", status: "done" }, false],
    ["browser_session", { action: "auth_save", name: "a" }, false],
    ["browser_other", {}, false],
  ])("refuse %s %j", (name, args, lookup) => {
    expect(typeof toolArgs(scope(lookup), name, args)).toBe("string");
  });

  test.each([
    ["browser_read", { mode: "drilldown", more: "Next" }],
    ["browser_verify", { checks: ["text:ok"] }],
    ["browser_inspect", { what: "network", session: "other" }],
    ["browser_inspect", { what: "tabs", tab_action: "new", url: "/help" }],
    ["browser_playbook", { action: "list" }],
    ["browser_playbook", { action: "memory", host: "shop.test" }],
    ["browser_playbook", { action: "save", id: "a-new-draft" }],
  ])("run %s %j on this session", (name, args) => {
    expect(toolArgs(scope(), name, args)).toMatchObject({ session: "s" });
  });

  test("lists sessions", () => {
    expect(toolArgs(scope(), "browser_session", { action: "list" })).toEqual({ action: "list" });
  });
});

describe("firstObject", () => {
  test("takes the first object of a reply that holds more", () => {
    const first = '{"action":"do","goal":"say \\"}\\" {"}';
    expect(firstObject(`${first} \n\nstray words\n${first}`)).toBe(first);
    expect(firstObject(' {"a":{"b":1}} ')).toBe('{"a":{"b":1}}');
    expect(firstObject("not JSON {}")).toBe("not JSON {}");
    expect(firstObject('{"cut":')).toBe('{"cut":');
  });
});

describe("helperHost", () => {
  let dir: string;
  let lookup = 0;
  const jev = deps.policy;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "do-helper-"));
    lookup = 0;
    deps.policy = () =>
      ({ name: "stub", calls: [], scoreNoul: async () => new Map([["lookup", lookup]]) }) as unknown as Policy;
  });
  afterEach(() => {
    deps.policy = jev;
    rmSync(dir, { recursive: true, force: true });
  });

  const result = (outcome: string, detail: string | null = null): agent.AgentResult =>
    ({ outcome, detail, page: {} }) as agent.AgentResult;

  interface Call {
    name: string;
    args: Record<string, unknown> | null;
  }
  const step = (args: Record<string, unknown>): Call => ({ name: "browser_do", args });
  const finish = (status: string, data: unknown[] = []): Call => ({
    name: "finish",
    args: { status, data, summary: "s" },
  });

  function setup(
    replies: (Call | Call[])[],
    outcomes: agent.AgentResult[] = [],
    goal = "Add the bag to the cart",
    jobs?: HelperJobs,
  ) {
    const asked: { messages: HelperMessage[]; only?: string }[] = [];
    const ran: { input: DoInput; readOnly: unknown }[] = [];
    const state: Record<string, unknown> = {
      plan: { goal, attempt: 1, values: [] },
      history: [],
      page: { url: "http://shop.test/", title: "Shop", text: "Bag", actions: [] },
      start_url: "http://shop.test/",
      max_attempts: 3,
      log: join(dir, "run.jsonl"),
    };
    let ids = 0;
    const helper = {
      name: "helper",
      jobs,
      calls: [],
      config: () => ({ model: "stub" }),
      converse: async (messages: readonly HelperMessage[], _tools: unknown, only?: string): Promise<HelperReply> => {
        asked.push({ messages: structuredClone([...messages]), only });
        const reply = replies.shift();
        if (!reply) throw new Error("no more replies");
        const calls = [reply].flat().map((call) => ({ id: `c${ids++}`, ...call }));
        return { message: { role: "assistant", tool_calls: calls.map((c) => c.id) }, calls };
      },
    } as unknown as HelperPolicy;
    const context = {
      sid: "s",
      state,
      helper,
      signal: new AbortController().signal,
      run: async (input: DoInput) => {
        ran.push({ input, readOnly: state.read_only });
        const plan = state.plan as { goal: string };
        if (input.goal) plan.goal = input.goal;
        return outcomes.shift() ?? result(agent.GOAL_REPORTED);
      },
      report: (res: agent.AgentResult) =>
        ({ status: OUTCOME_STATUS[res.outcome], url: "http://shop.test/", text: "Bag", log: "secret" }) as DoResult,
      snapshot: () => ({ actions: 0, hadSession: true, url: null, text: null }),
      tool: vi.fn(
        async (_name: string, _args: Record<string, unknown>): Promise<unknown> => ({ session: "s", text: "Bag" }),
      ),
      instruction: undefined as string | undefined,
    };
    /** What the model was given back for its last tool call, as of the nth turn. */
    const told = (n: number) => String(asked[n]?.messages.at(-1)?.content);
    return { context, asked, ran, state, told };
  }

  test("takes over a stop, runs the next step and answers", async () => {
    const { context, asked, ran, state, told } = setup(
      [step({ goal: "Open the bag page", values: { Password: "x", Search: "bag" } }), finish("success", ["Bag"])],
      [result(agent.GOAL_REPORTED)],
    );
    const got = await helperHost(context, result(agent.STUCK, "no viable action"));
    expect(ran[0]?.input).toMatchObject({ goal: "Open the bag page", values: { Search: "bag" }, hostless: true });
    expect(ran[0]?.input.values).not.toHaveProperty("Password");
    expect(asked[0]?.messages[0]).toEqual({ role: "system", content: STAND_IN_PROMPT });
    expect(told(0)).toContain('"goal":"Add the bag to the cart"');
    expect(told(0)).toContain('"status":"stuck"');
    expect(told(0)).toContain('"attempts_left":4');
    expect(told(0)).not.toContain("secret");
    expect(asked[1]?.messages.at(-2)).toMatchObject({ role: "assistant" });
    expect(asked[1]?.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "c0" });
    expect(told(1)).toContain('"status":"done"');
    expect(got.answer).toEqual({ status: "success", data: ["Bag"] });
    expect(got.result).toMatchObject({ outcome: agent.GOAL_REPORTED, detail: "s", extracted: ["Bag"] });
    expect((state.plan as { goal: string }).goal).toBe("Add the bag to the cart");
  });

  test("runs the other tools on this session and gets the drilldown rows inline", async () => {
    const file = join(dir, "rows.tsv");
    writeFileSync(file, "name\tqty\nbag\t2\n");
    const { context, told } = setup([
      { name: "browser_read", args: { mode: "drilldown", session: "other" } },
      { name: "browser_session", args: { action: "list" } },
      finish("success", [2]),
    ]);
    context.tool.mockResolvedValueOnce({
      session: "s",
      exit_code: 0,
      drilldown: { file, preview: [], notes: ["all 1 row(s) are in preview"], matched: 1, visited: 1 },
    });
    context.tool.mockResolvedValueOnce({ sessions: [{ id: "s" }, { id: "another", url: "http://bank.test/" }] });
    await helperHost(context, result(agent.STUCK));
    expect(context.tool.mock.calls[0]).toEqual(["browser_read", { mode: "drilldown", session: "s" }]);
    expect(told(1)).toContain("bag\\t2");
    expect(told(1)).not.toContain("preview");
    expect(told(1)).not.toContain("rows.tsv");
    expect(told(2)).toContain('"id":"s"');
    expect(told(2)).not.toContain("bank.test");
  });

  test("tells the model why a read, a tool or its arguments failed", async () => {
    const { context, asked, told } = setup([
      [
        { name: "browser_read", args: {} },
        { name: "browser_session", args: { action: "close" } },
        { name: "browser_do", args: null },
        finish("done"),
      ],
      finish("success"),
    ]);
    context.tool.mockRejectedValueOnce(new Error("no table"));
    await helperHost(context, result(agent.STUCK));
    const replies = asked[1]?.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
    expect(replies?.[0]).toContain("no table");
    expect(replies?.[1]).toContain("use finish");
    expect(replies?.[2]).toContain("not a JSON object");
    expect(told(1)).toContain("known status");
  });

  const jobs = (over: Partial<HelperJobs> = {}): HelperJobs => ({
    firstStep: "none",
    values: "stand-in",
    continue: "stand-in",
    answer: "stand-in",
    ...over,
  });

  test("leaves the caller's jobs to the caller", async () => {
    for (const [outcome, over] of [
      [agent.NEEDS_VALUE, { values: "host" }],
      [agent.STUCK, { continue: "host" }],
      [agent.GOAL_REPORTED, { answer: "host" }],
    ] as const) {
      const { context, asked } = setup([], [], "g", jobs(over));
      expect((await helperHost(context, result(outcome))).result.outcome).toBe(outcome);
      expect(asked).toHaveLength(0);
    }
    const values = setup(
      [step({ values: { Search: "bag" } })],
      [result(agent.GOAL_REPORTED)],
      "bag",
      jobs({ answer: "host" }),
    );
    const got = await helperHost(values.context, result(agent.NEEDS_VALUE));
    expect(values.told(0)).toContain("The caller writes the answer");
    expect(values.asked).toHaveLength(1);
    expect(got.answer).toBeUndefined();
    const gaveUp = setup([finish("success", [1])], [], "g", jobs({ answer: "host" }));
    const ended = await helperHost(gaveUp.context, result(agent.STUCK));
    expect(ended.answer).toBeUndefined();
    expect(ended.result.outcome).toBe(agent.STUCK);
  });

  test("writes the first instruction when no step has run", async () => {
    const written = setup([step({ goal: "Open the bag" }), finish("success")]);
    const got = await helperHost(written.context, null);
    expect(written.told(0)).toContain("write the first one");
    expect(written.ran[0]?.input.goal).toBe("Open the bag");
    expect(got.result.outcome).toBe(agent.GOAL_REPORTED);

    const silent = setup([], [result(agent.STUCK)]);
    expect((await helperHost(silent.context, null)).result.outcome).toBe(agent.STUCK);
    expect(silent.ran[0]?.input).toEqual({ session: "s", hostless: true });
  });

  test("does not take a done instruction of the caller's own wording for the goal", async () => {
    const { context, ran, told } = setup([step({ goal: "then add it" }), finish("success")]);
    context.instruction = "open the bag page";
    await helperHost(context, result(agent.GOAL_REPORTED));
    expect(told(0)).toContain('run with the instruction \\"open the bag page\\"'.replaceAll("\\", ""));
    expect(ran).toHaveLength(1);
  });

  test("does not run more steps once the loop finished a goal that changes things", async () => {
    const changing = setup([step({ goal: "choose again" }), finish("success")]);
    const got = await helperHost(changing.context, result(agent.GOAL_REPORTED));
    expect(changing.told(1)).toContain("already made");
    expect(changing.ran).toHaveLength(0);
    expect(got.result.outcome).toBe(agent.GOAL_REPORTED);

    lookup = 1;
    const looking = setup([step({ goal: "open page 2" }), finish("success", [1])], [], "Which order is latest?");
    await helperHost(looking.context, result(agent.GOAL_REPORTED));
    expect(looking.ran).toHaveLength(1);
  });

  test("refuses a first failed while steps remain, and takes the second", async () => {
    const { context, ran, told } = setup(
      [finish("failed"), step({ goal: "try the menu" }), finish("failed")],
      [result(agent.STUCK)],
    );
    const got = await helperHost(context, result(agent.STUCK));
    expect(told(1)).toContain("was refused once");
    expect(ran).toHaveLength(1);
    expect(got.answer).toEqual({ status: "failed", data: [] });
  });

  test("leaves needs_human and uncertain to the caller", async () => {
    for (const outcome of [agent.NEEDS_HUMAN, agent.UNCERTAIN]) {
      const { context, asked } = setup([]);
      const got = await helperHost(context, result(outcome));
      expect(got.result.outcome).toBe(outcome);
      expect(asked).toHaveLength(0);
    }
    const later = setup([[step({ goal: "submit" }), step({ goal: "submit again" })]], [result(agent.UNCERTAIN)]);
    expect((await helperHost(later.context, result(agent.STUCK))).result.outcome).toBe(agent.UNCERTAIN);
    expect(later.ran).toHaveLength(1);
  });

  test("runs a lookup's steps read-only and lifts the lock afterwards", async () => {
    lookup = 1;
    const { context, ran, state } = setup(
      [step({ goal: "Open orders" }), finish("success", [1])],
      [],
      "What is the latest order total?",
    );
    await helperHost(context, result(agent.STUCK));
    expect(ran[0]?.readOnly).toEqual({ allow: [] });
    expect(state.read_only).toBeUndefined();
  });

  test("does not report done while checks are unpassed, and maps not_allowed to blocked", async () => {
    const held = setup([finish("success", ["x"])]);
    (held.state.plan as { checks?: string[] }).checks = ["text:Saved"];
    expect((await helperHost(held.context, result(agent.STUCK))).result.outcome).toBe(agent.STUCK);
    const refused = setup([finish("not_allowed")]);
    expect((await helperHost(refused.context, result(agent.STUCK))).result.outcome).toBe(agent.BLOCKED);
  });

  test("refuses another site, never restarts past the attempt limit and stops on a helper error", async () => {
    const { context, ran, state, told } = setup([
      step({ url: "http://evil.test/" }),
      step({ goal: "again", restart: true }),
    ]);
    (state.plan as { attempt: number }).attempt = 10;
    const got = await helperHost(context, result(agent.ATTEMPT_BUDGET));
    expect(told(1)).toContain("url refused");
    expect(ran).toHaveLength(1);
    expect(ran[0]?.input.restart).toBeUndefined();
    expect(got.answer).toBeUndefined();
  });

  test("gives a step after a spent budget the next attempt on the same page", async () => {
    const { context, ran } = setup([step({ goal: "go on" }), finish("success", [1])]);
    await helperHost(context, result(agent.ATTEMPT_BUDGET));
    expect(ran[0]?.input).toMatchObject({ restart: true, url: "http://shop.test/" });
  });

  test("asks for the answer once the guard on calls is reached", async () => {
    const replies = Array.from({ length: 49 }, (_, i) => step({ goal: `step ${i}` }));
    const { context, asked, ran, state } = setup(
      [...replies, finish("failed")],
      Array.from({ length: 49 }, () => result(agent.STUCK)),
    );
    const got = await helperHost(context, result(agent.STUCK));
    expect(ran).toHaveLength(49);
    expect(state.max_attempts).toBe(3);
    expect(asked.at(-1)?.only).toBe("finish");
    expect(got.result.outcome).toBe(agent.STUCK);
    expect(got.answer).toEqual({ status: "failed", data: [] });
  });
});
