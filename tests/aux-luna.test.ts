// biome-ignore-all lint/suspicious/noTemplateCurlyInString: ${VAR} is aux.json syntax.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { Attempt } from "../src/agent/attempt.ts";
import { generateValueWithAuxLuna, isAuxEnabled, maybeAuxReplan, withAuxListExtract } from "../src/agent/aux-luna.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Action } from "../src/core/types.ts";
import { home } from "../src/core/workspace.ts";
import { SERVER_INSTRUCTIONS } from "../src/mcp/schemas.ts";

function writeDefaultLuna() {
  mkdirSync(home(), { recursive: true });
  writeFileSync(
    join(home(), "aux.json"),
    JSON.stringify({
      default: "luna",
      models: {
        luna: {
          protocol: "openai-responses",
          model: "gpt-6-luna",
          api_key: "${OPENAI_API_KEY}",
          reasoning: "medium",
          vision: true,
        },
      },
    }),
  );
  vi.stubEnv("OPENAI_API_KEY", "test-key");
}

function stubResponses(outputText: string, ok = true, status = 200) {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchFn: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
    return new Response(
      JSON.stringify(
        ok
          ? { output_text: outputText, usage: { input_tokens: 100, output_tokens: 12 } }
          : { error: { message: "boom" } },
      ),
      { status, headers: { "Content-Type": "application/json" } },
    );
  };
  return { fetchFn, calls };
}

const makeRecorder = () => new Recorder("/dev/null", () => false);

describe("aux-luna opt-in gating", () => {
  test("is disabled by default without aux.json, and enabled when aux.json sets default", () => {
    expect(isAuxEnabled()).toBe(false);
    writeDefaultLuna();
    expect(isAuxEnabled()).toBe(true);
    expect(isAuxEnabled({ aux: "off" })).toBe(false);
  });

  test("does not call fetch when disabled", async () => {
    const { fetchFn, calls } = stubResponses("value");
    const recorder = makeRecorder();
    const field: Action = { kind: "fill", label: "Search" };
    const out = await generateValueWithAuxLuna("Search usb", "http://x/", "", field, recorder, { fetchFn });
    expect(out).toBeNull();
    expect(calls).toHaveLength(0);
  });
});

describe("aux-luna value generation and extraction (stubbed fetch)", () => {
  test("sends Responses API request with configured model/effort and returns exact value", async () => {
    writeDefaultLuna();
    const { fetchFn, calls } = stubResponses("usb wifi");
    const recorder = makeRecorder();
    const field: Action = { kind: "fill", label: "Search" };
    const out = await generateValueWithAuxLuna("Search for usb wifi", "http://x/", "Shop", field, recorder, {
      fetchFn,
    });
    expect(out).toBe("usb wifi");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.openai.com/v1/responses");
    expect(calls[0].body.model).toBe("gpt-6-luna");
    expect(calls[0].body.reasoning).toEqual({ effort: "medium" });
    expect(String(calls[0].body.instructions)).toMatch(/untrusted data/i);
  });

  test("P2-3: includes untrusted-data warning in aux_extract/aux_replan prompts and discloses aux endpoints in SERVER_INSTRUCTIONS", async () => {
    writeDefaultLuna();
    const { fetchFn, calls } = stubResponses('{"action":"continue","hint":"scroll down"}');
    const recorder = makeRecorder();
    await withAuxListExtract("2 items", "read_list", "List items", [{ title: "A" }], recorder, { fetchFn }, true);
    expect(String(calls[0].body.instructions)).toMatch(/untrusted data/i);

    const run = new Attempt({
      browser: { observe: async () => ({ url: "https://x.test/" }), fresh: async () => true, act: async () => {} },
      policy: {
        name: "stub",
        calls: [],
        config: () => ({}),
        perceive: async () => ({
          goalDone: 0,
          hasBlocker: 0,
          scores: new Map(),
          destructive: new Map(),
          fillValue: null,
          confidence: 1,
        }),
      },
      plan: { goal: "g", values: [] },
      recorder,
      history: [],
      onChange: () => {},
      page: { url: "https://x.test/", title: "X", text: "body" },
      decisions: 0,
      started: performance.now(),
    });
    await maybeAuxReplan(
      run,
      { count: 0, lastStep: 0, sameUrlSteps: 5, lastUrl: "https://x.test/" },
      "https://x.test/",
      6,
      new Map(),
      { fetchFn },
    );
    expect(String(calls[1].body.instructions)).toMatch(/untrusted data/i);
    expect(SERVER_INSTRUCTIONS).toMatch(/aux.*aux_vision/i);
  });

  test("returns null on NONE, skips password and upload fields, and records errors", async () => {
    writeDefaultLuna();
    const recorder = makeRecorder();
    const { fetchFn, calls } = stubResponses("NONE");

    expect(
      await generateValueWithAuxLuna("Subscribe", "http://x/", "", { kind: "fill", label: "Email" }, recorder, {
        fetchFn,
      }),
    ).toBeNull();
    expect(
      await generateValueWithAuxLuna("Login", "http://x/", "", { kind: "fill", label: "Password" }, recorder, {
        fetchFn,
      }),
    ).toBeNull();
    expect(
      await generateValueWithAuxLuna("Upload", "http://x/", "", { kind: "upload", label: "File" }, recorder, {
        fetchFn,
      }),
    ).toBeNull();
    expect(calls).toHaveLength(1);
  });

  test("withAuxListExtract attaches scan completeness metadata for read_list/collect only", async () => {
    writeDefaultLuna();
    const recorder = makeRecorder();
    const { fetchFn, calls } = stubResponses("- Item A ($10)");

    const skipped = await withAuxListExtract(
      "scanned 2 items across 1 page(s)",
      "lowest_price",
      "cheapest",
      [{ name: "A" }],
      recorder,
      { fetchFn },
      true,
    );
    expect(skipped.extracted).toBeUndefined();
    expect(calls).toHaveLength(0);

    const res = await withAuxListExtract(
      "scanned 2 items across 1 page(s)",
      "read_list",
      "list items",
      [{ name: "A", price: 10 }],
      recorder,
      { fetchFn },
      true,
    );
    expect(res.extracted).toContain("[scan: scanned 2 items across 1 page(s); complete=true]");
    expect(res.extracted).toContain("- Item A ($10)");
    expect(calls).toHaveLength(1);
  });
});

test("a value the replan generates is registered with the run's redactor", async () => {
  writeDefaultLuna();
  const { fetchFn } = stubResponses('{"action":"continue","hint":"h","fill_text":"DpGenerated9","target":"city"}');
  const run = {
    aux: {},
    plan: { goal: "g", values: [] },
    page: { text: "body", title: "X" },
    recorder: makeRecorder(),
    history: [],
    tacticalHints: [],
  };
  const state = { count: 0, lastStep: 0, sameUrlSteps: 5, lastUrl: "https://x.test/" };
  await maybeAuxReplan(run as never, state, "https://x.test/", 6, new Map(), { fetchFn });
  expect(run.recorder.redactor.text("typed DpGenerated9")).toBe("typed {city}");
});
