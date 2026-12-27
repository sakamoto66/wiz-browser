/** Unit tests for Layer 4 `FetchHelperPolicy` & `createHelperFromEnv`. Zero live API calls. */

import { describe, expect, test, vi } from "vitest";
import { PolicyError } from "../src/core/types.ts";
import { createHelperFromEnv, FetchHelperPolicy, type HelperFetch } from "../src/policies/helper.ts";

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
  test("createHelperFromEnv returns null when no helper API key is set, and rejects live client under VITEST", () => {
    expect(createHelperFromEnv()).toBeNull();
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    expect(() => createHelperFromEnv()).toThrow(PolicyError);
    expect(() => createHelperFromEnv()).toThrow(/Vitest.*fetch/i);
    vi.unstubAllEnvs();
    expect(
      () => new FetchHelperPolicy({ apiKey: "", fetch: async () => ({ status: 200, json: async () => ({}) }) }),
    ).toThrow(/API key is not set/);
  });

  test("the OpenAI key is not sent to another address", () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-openai");
    const fetch: HelperFetch = async () => ({ status: 200, json: async () => ({}) });
    const elsewhere = [
      "https://proxy.example/v1",
      "https://api.openai.com.evil.example/v1",
      "https://api.openai.com@evil.example/v1",
      "http://api.openai.com/v1",
    ];
    for (const url of elsewhere) {
      vi.stubEnv("WIZ_BROWSER_HELPER_BASE_URL", url);
      expect(createHelperFromEnv()).toBeNull();
      expect(() => new FetchHelperPolicy({ fetch })).toThrow(/API key is not set/);
    }
    vi.stubEnv("WIZ_BROWSER_HELPER_API_KEY", "sk-own");
    expect(new FetchHelperPolicy({ fetch }).apiKey).toBe("sk-own");
    vi.unstubAllEnvs();
    vi.stubEnv("OPENAI_API_KEY", "sk-openai");
    expect(new FetchHelperPolicy({ fetch }).apiKey).toBe("sk-openai");
  });

  test("config() normalizes trailing slash and respects env overrides", () => {
    vi.stubEnv("WIZ_BROWSER_HELPER_BASE_URL", "https://proxy.example/v1///");
    vi.stubEnv("WIZ_BROWSER_HELPER_MODEL", "gpt-5-mini");
    const { fetch } = mockHelperFetch([]);
    const helper = new FetchHelperPolicy({ apiKey: "k", fetch });
    expect(helper.config()).toEqual({ provider: "helper", model: "gpt-5-mini", base_url: "https://proxy.example/v1" });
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

  test("lets the next step reason with its conversation and no output limit", async () => {
    const { fetch, sent } = mockHelperFetch([okJson({ action: "read" }, "openai/gpt-6-luna")]);
    const helper = new FetchHelperPolicy({ apiKey: "sk-1", model: "openai/gpt-6-luna", fetch });
    const input = {
      goal: "g",
      stop: { status: "stuck" },
      page: { url: "https://a.test", title: "A", text: "t", elements: [] },
      happened: [],
      attempts_left: 2,
      finish_only: false,
    };
    const res = await helper.nextStep(input, [{ sent: input, reply: { action: "read" } }]);
    expect(res).toMatchObject({ action: "read" });
    expect(sent[0].body.reasoning_effort).toBe("low");
    expect(sent[0].body.max_completion_tokens).toBeUndefined();
    expect((sent[0].body.messages as { role: string }[]).map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
    await helper.close();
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
    ).rejects.toThrow(/must be an object/);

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
