import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { AgentResult } from "../src/agent/index.ts";
import type { Recorder } from "../src/core/metrics.ts";
import { recordHostInput, recordHostReply, redactorForState } from "../src/service/do-log.ts";
import { tmpPath } from "./helpers.ts";

function fakeRecorder() {
  const events: Array<Record<string, unknown>> = [];
  const recorder = {
    event: (type: string, fields: Record<string, unknown> = {}) => events.push({ type, ...fields }),
  } as unknown as Recorder;
  return { events, recorder };
}

describe("host instructions in the run log", () => {
  it("logs labels and writes values as placeholders", () => {
    const { events, recorder } = fakeRecorder();
    recordHostInput(
      recorder,
      1,
      {
        params: { price_min: "100000" },
        values: { 価格設定: "100000", 数量: "2" },
        checkpoints: [{ expect: ["url:pdf_pr=100000-", "text:下限が100000"] }],
        note: "100000 の次に (1.5) を入れる",
      },
      [{ label: "メモ", value: "(1.5)" }],
    );

    expect(events[0]).toMatchObject({
      type: "host_input",
      value_labels: ["価格設定", "数量"],
      param_names: ["price_min"],
      checkpoints: [{ expect: ["url:pdf_pr={price_min}-", "text:下限が{price_min}"] }],
      note: "{price_min} の次に {メモ} を入れる",
    });
  });

  it("leaves a value that is only part of a longer word or number", () => {
    const { events, recorder } = fakeRecorder();

    recordHostInput(recorder, 1, { values: { box: "on", size: "16" }, note: "done in 2016: 16GB, on" }, []);

    expect(events[0]).toMatchObject({ note: "done in 2016: {size}GB, {box}" });
  });

  it("logs the page the call opened, without its query values, and the buttons it allowed", () => {
    const { events, recorder } = fakeRecorder();

    recordHostInput(recorder, 1, { allow_controls: ["Show more"] }, [], "https://app.test/list?token=abc");
    recordHostInput(recorder, 1, {}, []);

    recordHostInput(recorder, 1, { values: { account: "12345678" }, allow_controls: ["Show 12345678"] }, []);

    expect(events[0]).toMatchObject({ allow_controls: ["Show more"] });
    expect(events[2]).toMatchObject({ allow_controls: ["Show {account}"] });
    expect(String(events[0].url)).toMatch(/^https:\/\/app\.test\/list\?token=/);
    expect(String(events[0].url)).not.toContain("abc");
    expect(events[1].url).toBeUndefined();
  });

  it("registers exactly the environment values a browser definition expands, wherever they stand", () => {
    const home = tmpPath();
    vi.stubEnv("WIZ_BROWSER_HOME", home);
    vi.stubEnv("REVIEW_TOKEN", "tok-value-111");
    vi.stubEnv("REVIEW_LOCAL", "local-value-222");
    vi.stubEnv("REVIEW_CREATE", "create-value-333");
    vi.stubEnv("REVIEW_BODY", "body-value-444");
    vi.stubEnv("REVIEW_DELETE", "delete-value-555");
    vi.stubEnv("REVIEW_DIR", "dir-value-666");
    vi.stubEnv("REVIEW_UNSET", "");
    mkdirSync(home, { recursive: true });
    const ref = (name: string, fallback?: string) => `\${${name}${fallback ? `:-${fallback}` : ""}}`;
    writeFileSync(
      join(home, "browsers.json"),
      JSON.stringify({
        browsers: {
          reviewurl: {
            type: "remote",
            url: `https://api.example.com/${ref("REVIEW_TOKEN")}`,
            headers: {
              "X-Plain": "literal-token-value",
              "X-Fallback": ref("REVIEW_UNSET", "fallback-value-777"),
            },
            remote_tmp_dir: `/srv/${ref("REVIEW_DIR")}`,
            env: { LOCAL_KEY: ref("REVIEW_LOCAL"), PLAIN_FLAG: "false" },
          },
          reviewsession: {
            type: "remote",
            session: {
              create: {
                method: "POST",
                url: `https://api.example.com/make?k=${ref("REVIEW_CREATE")}`,
                headers: { "X-Create": ref("REVIEW_CREATE") },
                body: { note: ref("REVIEW_BODY") },
              },
              url_from: "url",
              id_from: "id",
              delete: {
                method: "DELETE",
                url: `https://api.example.com/make/{session_id}?k=${ref("REVIEW_DELETE")}`,
                headers: { "X-Del": ref("REVIEW_DELETE") },
              },
            },
          },
        },
      }),
    );
    try {
      const fromUrl = redactorForState({ engine: "reviewurl", plan: { values: [], files: [] } });
      expect(fromUrl.text("a tok-value-111 b")).toBe("a [secret:REVIEW_TOKEN] b");
      expect(fromUrl.text("a local-value-222 b")).toBe("a [secret:REVIEW_LOCAL] b");
      expect(fromUrl.text("a dir-value-666 b")).toBe("a [secret:REVIEW_DIR] b");
      expect(fromUrl.text("a fallback-value-777 b")).toBe("a [secret:REVIEW_UNSET] b");
      // Literal definition values are not expanded variables, so they are not registered.
      expect(fromUrl.text("false")).toBe("false");
      expect(fromUrl.text("literal-token-value")).toBe("literal-token-value");

      const fromSession = redactorForState({ engine: "reviewsession", plan: { values: [], files: [] } });
      expect(fromSession.text("a create-value-333 b")).toBe("a [secret:REVIEW_CREATE] b");
      expect(fromSession.text("a body-value-444 b")).toBe("a [secret:REVIEW_BODY] b");
      expect(fromSession.text("a delete-value-555 b")).toBe("a [secret:REVIEW_DELETE] b");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("logs why the call stopped", () => {
    const { events, recorder } = fakeRecorder();
    const result = { outcome: "stuck", detail: 'item "x" was chosen 3 times', actions: 2 } as unknown as AgentResult;

    recordHostReply(recorder, 1, {}, [], result);

    expect(events).toEqual([
      { type: "host_reply", attempt: 1, outcome: "stuck", detail: 'item "x" was chosen 3 times', actions: 2 },
    ]);
  });
});
