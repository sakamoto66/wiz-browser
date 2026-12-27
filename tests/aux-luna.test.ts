import { afterEach, describe, expect, test } from "vitest";
import { generateValueWithAuxLuna, isAuxEnabled, withAuxListExtract } from "../src/agent/aux-luna.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Action } from "../src/core/types.ts";

const savedEnv = { ...process.env };

afterEach(() => {
  for (const key of ["WIZ_BROWSER_AUX_LLM", "WIZ_BROWSER_AUX_MODEL", "WIZ_BROWSER_AUX_EFFORT", "OPENAI_API_KEY"]) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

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
  test("is disabled by default and requires both WIZ_BROWSER_AUX_LLM and OPENAI_API_KEY", () => {
    expect(isAuxEnabled({})).toBe(false);
    expect(isAuxEnabled({ OPENAI_API_KEY: "k" })).toBe(false);
    expect(isAuxEnabled({ WIZ_BROWSER_AUX_LLM: "1" })).toBe(false);
    expect(isAuxEnabled({ WIZ_BROWSER_AUX_LLM: "0", OPENAI_API_KEY: "k" })).toBe(false);
    expect(isAuxEnabled({ WIZ_BROWSER_AUX_LLM: "1", OPENAI_API_KEY: "k" })).toBe(true);
    expect(isAuxEnabled({ WIZ_BROWSER_AUX_LLM: "true", OPENAI_API_KEY: "k" })).toBe(true);
  });

  test("does not call fetch when disabled", async () => {
    delete process.env.WIZ_BROWSER_AUX_LLM;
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
    process.env.WIZ_BROWSER_AUX_LLM = "1";
    process.env.OPENAI_API_KEY = "test-key";
    process.env.WIZ_BROWSER_AUX_MODEL = "gpt-6-luna";
    process.env.WIZ_BROWSER_AUX_EFFORT = "medium";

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
  });

  test("returns null on NONE, skips password and upload fields, and records errors", async () => {
    process.env.WIZ_BROWSER_AUX_LLM = "1";
    process.env.OPENAI_API_KEY = "test-key";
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
    process.env.WIZ_BROWSER_AUX_LLM = "1";
    process.env.OPENAI_API_KEY = "test-key";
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
