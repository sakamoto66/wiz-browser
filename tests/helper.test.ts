/** Unit tests for Layer 4 `FetchHelperPolicy`, `createHelper` and hostless.toml. Zero live API calls. */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { PolicyError } from "../src/core/types.ts";
import { createHelper, FetchHelperPolicy, type HelperFetch } from "../src/policies/helper.ts";
import { loadHelperConfig } from "../src/policies/helper-config.ts";

function mockHelperFetch(responses: Array<{ status: number; body?: unknown; error?: Error }>): {
  fetch: HelperFetch;
  sent: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }>;
} {
  const sent: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  let idx = 0;
  const fetch: HelperFetch = async (url, init) => {
    sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const next = responses[Math.min(idx++, responses.length - 1)];
    if (next.error) throw next.error;
    return { status: next.status, json: async () => next.body };
  };
  return { fetch, sent };
}

const okJson = (content: unknown, model = "gpt-4o-mini") => ({
  status: 200,
  body: {
    model,
    usage: { prompt_tokens: 120, completion_tokens: 24 },
    choices: [{ message: { content: typeof content === "string" ? content : JSON.stringify(content) } }],
  },
});

describe("HelperPolicy guard and factory", () => {
  const stub: HelperFetch = async () => ({ status: 200, json: async () => ({}) });
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hostless-toml-"));
    vi.stubEnv("WIZ_BROWSER_HOME", dir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const write = (text: string, folder = dir) => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "hostless.toml"), text);
  };
  const SERVICE = '[services.proxy]\nbase_url = "https://proxy.example/v1///"\napi_key_env = "PROXY_KEY"\n';

  test("createHelper returns null without the key, and rejects a live client under VITEST", () => {
    expect(createHelper()).toBeNull();
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    expect(() => createHelper()).toThrow(PolicyError);
    expect(() => createHelper()).toThrow(/Vitest.*fetch/i);
    expect(() => new FetchHelperPolicy({ apiKey: "", fetch: stub })).toThrow(/API key is not set/);
  });

  test("without a file: OpenAI, its key and every job for the stand-in", () => {
    expect(loadHelperConfig()).toMatchObject({
      baseUrl: "https://api.openai.com/v1",
      apiKeyEnv: "OPENAI_API_KEY",
      model: "gpt-4o-mini",
      effort: "medium",
      jobs: { firstStep: "none", values: "stand-in", continue: "stand-in", answer: "stand-in" },
    });
  });

  test("a project's keys win, but it cannot name where the key and the pages go", () => {
    write(`${SERVICE}[stand_in]\nservice = "proxy"\nmodel = "user-model"\n[jobs]\nvalues = "host"\n`);
    const project = join(dir, "repo");
    write('[stand_in]\nmodel = "project-model"\nreasoning_effort = "low"\n', join(project, ".wiz-browser"));
    vi.spyOn(process, "cwd").mockReturnValue(project);
    expect(loadHelperConfig()).toMatchObject({
      service: "proxy",
      baseUrl: "https://proxy.example/v1",
      apiKeyEnv: "PROXY_KEY",
      model: "project-model",
      effort: "low",
      jobs: { values: "host", answer: "stand-in" },
    });
    write(SERVICE, join(project, ".wiz-browser"));
    expect(() => loadHelperConfig()).toThrow(/user's hostless.toml only/);
    vi.restoreAllMocks();
  });

  test("the OpenAI key goes to another address only when the user's file says so", () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-openai");
    write(`${SERVICE}[stand_in]\nservice = "proxy"\n`);
    expect(createHelper()).toBeNull();
  });

  test.each([
    ['[stand_in]\nservice = "nowhere"\n', /not in \[services\]/],
    ['[stand_in]\nreasoning_effort = "max"\n', /must be one of/],
    ['[jobs]\nvalues = "none"\n', /must be one of/],
    ['[jobs]\nother = "host"\n', /unknown key/],
    ["[other]\n", /unknown key/],
    ["jobs = 1\n", /must be a table/],
    ['[services.a]\nbase_url = "https://a.test"\n', /needs base_url and api_key_env/],
    ['[services.a]\nbase_url = "ftp://a.test"\napi_key_env = "A"\n', /base_url must be/],
    ['[services.a]\nbase_url = "https://a.test"\napi_key_env = "sk-literal"\n', /api_key_env must be/],
    ["[", /not valid TOML/],
  ])("refuses %j", (text, message) => {
    write(text);
    expect(() => loadHelperConfig()).toThrow(message);
  });
});

describe("FetchHelperPolicy operations", () => {
  test("synthesizeValues strips password fields, ignores unknown labels, and coerces finite numbers", async () => {
    const { fetch, sent } = mockHelperFetch([
      okJson({ values: { CheckIn: "15/06/2026", Guests: 3, Password: "leaked", Unknown: "x", Empty: "" } }),
    ]);
    const helper = new FetchHelperPolicy({ apiKey: "sk-1", fetch });
    const out = await helper.synthesizeValues({
      goal: "Book on June 15 2026 for 3 guests",
      fields: [
        { label: "CheckIn", placeholder: "DD/MM/YYYY" },
        { label: "Guests", role: "spinbutton" },
        { label: "Password", role: "password" },
        { label: "Secret Passwd", role: "textbox" },
      ],
      pageSnippet: "Booking form",
      existingValues: [
        { label: "City", value: "Lisbon" },
        { label: "Account Password", value: "hunter2" },
      ],
    });
    expect(out).toEqual({ CheckIn: "15/06/2026", Guests: "3" });
    const promptText = JSON.stringify(sent[0].body);
    expect(promptText).not.toContain("hunter2");
    expect(promptText).not.toContain("Secret Passwd");
    expect(helper.calls[0]).toMatchObject({
      provider: "helper",
      model: "gpt-4o-mini",
      purpose: "synthesize_values",
      input_tokens: 120,
      output_tokens: 24,
    });

    // All-password fields return {} without making any HTTP call.
    const countBefore = sent.length;
    expect(
      await helper.synthesizeValues({
        goal: "Login",
        fields: [{ label: "Password", role: "password" }],
        pageSnippet: "",
        existingValues: [],
      }),
    ).toEqual({});
    expect(sent).toHaveLength(countBefore);
  });

  test("diagnoseStall and replanMidRun normalize diagnosis, valid/invalid zones, and already_has_answer", async () => {
    const { fetch } = mockHelperFetch([
      okJson({ diagnosis: "  Click Search first  " }),
      okJson({ diagnosis: "   " }),
      okJson({
        diagnosis: "Wrong tab",
        next_strategy: "Open toolbar sort",
        recommended_zone: "toolbar_sort",
        already_has_answer: false,
      }),
      okJson({
        diagnosis: "Found on page",
        next_strategy: "",
        recommended_zone: "UNKNOWN_ZONE",
        already_has_answer: true,
      }),
    ]);
    const helper = new FetchHelperPolicy({ apiKey: "sk-1", fetch });
    const baseStall = {
      goal: "Find",
      url: "https://a.test",
      title: "A",
      pageSnippet: "text",
      recentHistory: [],
      availableControls: ["click:Search"],
    };
    expect(await helper.diagnoseStall(baseStall)).toBe("Click Search first");
    expect(await helper.diagnoseStall(baseStall)).toBeNull();

    const baseReplan = { ...baseStall, history: [], evidenceUrls: ["https://a.test"] };
    expect(await helper.replanMidRun(baseReplan)).toEqual({
      diagnosis: "Wrong tab",
      next_strategy: "Open toolbar sort",
      recommended_zone: "TOOLBAR_SORT",
      already_has_answer: false,
    });
    expect(await helper.replanMidRun(baseReplan)).toEqual({
      diagnosis: "Found on page",
      next_strategy: "",
      recommended_zone: null,
      already_has_answer: true,
    });
  });

  test("extractStructured unwraps scalar objects when asksForObjectKeys=false and keeps objects when true", async () => {
    const { fetch } = mockHelperFetch([
      okJson({ status: "SUCCESS", retrieved_data: [{ shipping: "Flat Rate" }, { total: 42.5 }, "Plain"] }),
      okJson({ status: "SUCCESS", retrieved_data: [{ name: "Alice", score: 10 }] }),
      okJson({ status: "NOT_FOUND_ERROR", retrieved_data: [] }),
    ]);
    const helper = new FetchHelperPolicy({ apiKey: "sk-1", fetch });
    const evidence = [{ url: "https://a.test", title: "A", text: "Flat Rate 42.5" }];

    expect(
      await helper.extractStructured({
        goal: "What is shipping?",
        asksForObjectKeys: false,
        collectedEvidence: evidence,
      }),
    ).toEqual({
      status: "SUCCESS",
      retrieved_data: ["Flat Rate", 42.5, "Plain"],
    });
    expect(
      await helper.extractStructured({
        goal: "Return JSON objects with keys name, score",
        asksForObjectKeys: true,
        collectedEvidence: evidence,
      }),
    ).toEqual({
      status: "SUCCESS",
      retrieved_data: [{ name: "Alice", score: 10 }],
    });
    expect(
      await helper.extractStructured({ goal: "Missing", asksForObjectKeys: false, collectedEvidence: evidence }),
    ).toEqual({
      status: "NOT_FOUND_ERROR",
      retrieved_data: [],
    });
  });

  test("uses gpt-5 reasoning_effort=none and retries transient 429/503 responses", async () => {
    const { fetch, sent } = mockHelperFetch([
      { status: 429 },
      { status: 503 },
      okJson({ diagnosis: "Retry worked" }, "gpt-5-mini"),
    ]);
    const helper = new FetchHelperPolicy({ apiKey: "sk-1", model: "gpt-5-mini", fetch });
    const res = await helper.diagnoseStall({
      goal: "g",
      url: "https://a.test",
      title: "A",
      pageSnippet: "s",
      recentHistory: [],
      availableControls: [],
    });
    expect(res).toBe("Retry worked");
    expect(sent).toHaveLength(3);
    expect(sent[0].body.max_completion_tokens).toBe(180);
    expect(sent[0].body.reasoning_effort).toBe("none");
    expect(sent[0].body.temperature).toBeUndefined();
    await helper.close();
  });

  test.each(["gpt-6-luna", "openai/gpt-6-luna"])("turns reasoning off for %s", async (model) => {
    const { fetch, sent } = mockHelperFetch([okJson({ diagnosis: "ok" }, model)]);
    const helper = new FetchHelperPolicy({ apiKey: "sk-1", model, fetch });
    await helper.diagnoseStall({
      goal: "g",
      url: "https://a.test",
      title: "A",
      pageSnippet: "s",
      recentHistory: [],
      availableControls: [],
    });
    expect(sent[0].body.reasoning_effort).toBe("none");
    expect(sent[0].body.max_completion_tokens).toBe(180);
    expect(sent[0].body.max_tokens).toBeUndefined();
    await helper.close();
  });

  const toolReply = (message: unknown) => ({
    status: 200,
    body: { usage: { prompt_tokens: 10, completion_tokens: 2 }, choices: [{ message }] },
  });
  const tools = [{ name: "finish", description: "d", parameters: { type: "object" } }];

  test("calls tools with its conversation, reasoning and no output limit, and gives the message back whole", async () => {
    const call = (args: string) => ({ id: "c1", type: "function", function: { name: "finish", arguments: args } });
    const message = { role: "assistant", content: null, reasoning_details: [{ data: "x" }] };
    const { fetch, sent } = mockHelperFetch([
      toolReply({ ...message, tool_calls: [call('{"a":1} junk'), call("[1]"), call("")] }),
    ]);
    const base = { apiKey: "sk-1", baseUrl: "https://openrouter.test/v1", model: "openai/gpt-6-luna", fetch };
    const helper = new FetchHelperPolicy(base);
    const messages = [
      { role: "system", content: "s" },
      { role: "user", content: "u" },
    ];
    const res = await helper.converse(messages, tools, "finish");
    expect(res.message).toMatchObject(message);
    expect(res.calls.map((c) => c.args)).toEqual([{ a: 1 }, null, {}]);
    expect(sent[0].body).toMatchObject({
      messages,
      reasoning_effort: "medium",
      tools: [{ type: "function", function: tools[0] }],
      tool_choice: { type: "function", function: { name: "finish" } },
    });
    expect(sent[0].body.max_completion_tokens).toBeUndefined();
    expect(sent[0].body.response_format).toBeUndefined();
    expect(helper.calls).toHaveLength(1);
    await helper.close();
  });

  test("turns reasoning off for tools on OpenAI itself, and leaves other models their temperature", async () => {
    const { fetch, sent } = mockHelperFetch([toolReply({ content: "text" })]);
    await new FetchHelperPolicy({ apiKey: "k", model: "gpt-6-luna", fetch }).converse([], tools);
    expect(sent[0].body.reasoning_effort).toBe("none");
    expect(sent[0].body.tool_choice).toBeUndefined();
    await new FetchHelperPolicy({ apiKey: "k", model: "other-model", fetch }).converse([], tools);
    expect(sent[1].body.temperature).toBe(0);
    const empty = mockHelperFetch([toolReply({ content: " " })]).fetch;
    await expect(new FetchHelperPolicy({ apiKey: "k", fetch: empty }).converse([], tools)).rejects.toThrow(/empty/);
  });

  test("throws PolicyError on HTTP 400, empty/invalid JSON, connection failure, and AbortSignal", async () => {
    await expect(
      new FetchHelperPolicy({ apiKey: "k", fetch: mockHelperFetch([{ status: 400 }]).fetch }).diagnoseStall({
        goal: "g",
        url: "u",
        title: "t",
        pageSnippet: "s",
        recentHistory: [],
        availableControls: [],
      }),
    ).rejects.toThrow(/HTTP 400/);

    await expect(
      new FetchHelperPolicy({ apiKey: "k", fetch: mockHelperFetch([okJson("   ")]).fetch }).diagnoseStall({
        goal: "g",
        url: "u",
        title: "t",
        pageSnippet: "s",
        recentHistory: [],
        availableControls: [],
      }),
    ).rejects.toThrow(/empty response/);

    await expect(
      new FetchHelperPolicy({ apiKey: "k", fetch: mockHelperFetch([okJson("not-json")]).fetch }).diagnoseStall({
        goal: "g",
        url: "u",
        title: "t",
        pageSnippet: "s",
        recentHistory: [],
        availableControls: [],
      }),
    ).rejects.toThrow(/Invalid Helper JSON/);

    await expect(
      new FetchHelperPolicy({ apiKey: "k", fetch: mockHelperFetch([okJson("[1,2]")]).fetch }).diagnoseStall({
        goal: "g",
        url: "u",
        title: "t",
        pageSnippet: "s",
        recentHistory: [],
        availableControls: [],
      }),
    ).rejects.toThrow(/Invalid Helper JSON/);

    await expect(
      new FetchHelperPolicy({
        apiKey: "k",
        fetch: mockHelperFetch([{ status: 200, error: new TypeError("net") }]).fetch,
      }).diagnoseStall({
        goal: "g",
        url: "u",
        title: "t",
        pageSnippet: "s",
        recentHistory: [],
        availableControls: [],
      }),
    ).rejects.toThrow(/connection failed/);

    const ac = new AbortController();
    ac.abort(new Error("helper-aborted"));
    await expect(
      new FetchHelperPolicy({ apiKey: "k", signal: ac.signal, fetch: mockHelperFetch([]).fetch }).diagnoseStall({
        goal: "g",
        url: "u",
        title: "t",
        pageSnippet: "s",
        recentHistory: [],
        availableControls: [],
      }),
    ).rejects.toThrow("helper-aborted");
  });
});
