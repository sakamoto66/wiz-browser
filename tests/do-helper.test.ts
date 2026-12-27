import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import * as agent from "../src/agent/index.ts";
import { deps } from "../src/commands/context.ts";
import type { HelperPolicy, HelperStep, HelperStepInput, Policy } from "../src/core/types.ts";
import { firstObject, parseStep } from "../src/policies/helper-step.ts";
import { allowedStepUrl, helperHost } from "../src/service/do-helper.ts";
import type { DoInput } from "../src/service/types.ts";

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

describe("parseStep", () => {
  test("reads the three actions and refuses anything else", () => {
    expect(parseStep({ action: "read", extra: "n" })).toEqual({ action: "read" });
    expect(parseStep({ action: "do", goal: " g ", values: { Search: 40 }, url: "", restart: "yes" })).toEqual({
      action: "do",
      goal: "g",
      values: { Search: "40" },
      url: undefined,
      restart: false,
    });
    expect(parseStep({ action: "finish", status: "not_found", data: "x" })).toMatchObject({ data: [] });
    expect(() => parseStep({ action: "finish", status: "done" })).toThrow("answer status");
    expect(() => parseStep({ action: "click" })).toThrow("unknown action");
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

  function setup(replies: HelperStep[], outcomes: agent.AgentResult[] = [], goal = "Add the bag to the cart") {
    const asked: HelperStepInput[] = [];
    const ran: { input: DoInput; readOnly: unknown }[] = [];
    const kept: HelperStepInput[][] = [];
    const state: Record<string, unknown> = {
      plan: { goal, attempt: 1, values: [] },
      history: [],
      page: { url: "http://shop.test/", title: "Shop", text: "Bag", actions: [] },
      start_url: "http://shop.test/",
      max_attempts: 3,
      log: join(dir, "run.jsonl"),
    };
    const helper = {
      name: "helper",
      calls: [],
      config: () => ({ model: "stub" }),
      nextStep: async (input: HelperStepInput, earlier: readonly { sent: HelperStepInput }[]) => {
        asked.push(structuredClone(input));
        kept.push(earlier.map((t) => structuredClone(t.sent)));
        const reply = replies.shift();
        if (!reply) throw new Error("no more replies");
        return reply;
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
    };
    return { context, asked, ran, state, kept };
  }

  const finish = (status: "success" | "not_found" | "not_allowed" | "failed", data: unknown[] = []): HelperStep => ({
    action: "finish",
    status,
    data,
    summary: "s",
  });

  test("takes over a stop, runs the next step and answers", async () => {
    const { context, asked, ran, state, kept } = setup(
      [
        { action: "do", goal: "Open the bag page", values: { Password: "x", Search: "bag" } },
        finish("success", ["Bag"]),
      ],
      [result(agent.GOAL_REPORTED)],
    );
    const got = await helperHost(context, result(agent.STUCK, "no viable action"));
    expect(ran[0]?.input).toMatchObject({ goal: "Open the bag page", values: { Search: "bag" }, hostless: true });
    expect(ran[0]?.input.values).not.toHaveProperty("Password");
    expect(asked[0]).toMatchObject({ goal: "Add the bag to the cart", stop: { status: "stuck" }, attempts_left: 9 });
    expect(asked[0]?.happened[0]).toContain("Add the bag to the cart -> stuck");
    expect(asked[1]).toMatchObject({ goal: "Add the bag to the cart" });
    expect(asked[1]?.happened[0]).toContain("Open the bag page -> done");
    expect(kept.at(-1)).toEqual([asked[0]]);
    expect(got.answer).toEqual({ status: "success", data: ["Bag"] });
    expect(got.result).toMatchObject({ outcome: agent.GOAL_REPORTED, extracted: ["Bag"] });
    expect((state.plan as { goal: string }).goal).toBe("Add the bag to the cart");
  });

  test("does not run more steps once the loop finished a goal that changes things", async () => {
    const changing = setup([{ action: "do", goal: "choose again" }]);
    const got = await helperHost(changing.context, result(agent.GOAL_REPORTED));
    expect(changing.asked[0]?.finish_only).toBe(true);
    expect(changing.ran).toHaveLength(0);
    expect(got.result.outcome).toBe(agent.GOAL_REPORTED);

    lookup = 1;
    const looking = setup(
      [{ action: "do", goal: "open page 2" }, finish("success", [1])],
      [],
      "Which order is latest?",
    );
    await helperHost(looking.context, result(agent.GOAL_REPORTED));
    expect(looking.asked[0]?.finish_only).toBe(false);
    expect(looking.ran).toHaveLength(1);
  });

  test("refuses a first failed while steps remain, and takes the second", async () => {
    const { context, asked, ran } = setup(
      [finish("failed"), { action: "do", goal: "try the menu" }, finish("failed")],
      [result(agent.STUCK)],
    );
    const got = await helperHost(context, result(agent.STUCK));
    expect(asked[1]?.happened.at(-1)).toContain("was refused once");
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
  });

  test("runs a lookup's steps read-only and lifts the lock afterwards", async () => {
    lookup = 1;
    const { context, ran, state } = setup(
      [{ action: "do", goal: "Open orders" }, finish("success", [1])],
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
    const { context, asked, ran, state } = setup([
      { action: "do", url: "http://evil.test/" },
      { action: "do", goal: "again", restart: true },
    ]);
    (state.plan as { attempt: number }).attempt = 10;
    const got = await helperHost(context, result(agent.ATTEMPT_BUDGET));
    expect(asked[1]?.happened[0]).toContain("url refused");
    expect(ran).toHaveLength(1);
    expect(ran[0]?.input.restart).toBeUndefined();
    expect(got.answer).toBeUndefined();
  });

  test("gives a step after a spent budget the next attempt on the same page", async () => {
    const { context, ran } = setup([{ action: "do", goal: "go on" }, finish("success", [1])]);
    await helperHost(context, result(agent.ATTEMPT_BUDGET));
    expect(ran[0]?.input).toMatchObject({ restart: true, url: "http://shop.test/" });
  });

  test("asks for the answer once the guard on calls is reached", async () => {
    const replies: HelperStep[] = Array.from({ length: 49 }, (_, i) => ({ action: "do", goal: `step ${i}` }));
    const { context, asked, ran, state } = setup(
      [...replies, finish("failed")],
      Array.from({ length: 49 }, () => result(agent.STUCK)),
    );
    const got = await helperHost(context, result(agent.STUCK));
    expect(ran).toHaveLength(49);
    expect(state.max_attempts).toBe(3);
    expect(asked.at(-1)?.finish_only).toBe(true);
    expect(got.result.outcome).toBe(agent.STUCK);
  });
});
