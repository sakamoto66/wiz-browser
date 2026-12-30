import { describe, expect, it } from "vitest";

import type { AgentResult } from "../src/agent/index.ts";
import type { Recorder } from "../src/core/metrics.ts";
import { recordHostInput, recordHostReply } from "../src/service/do-log.ts";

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

  it("logs why the call stopped", () => {
    const { events, recorder } = fakeRecorder();
    const result = { outcome: "stuck", detail: 'item "x" was chosen 3 times', actions: 2 } as unknown as AgentResult;

    recordHostReply(recorder, 1, {}, [], result);

    expect(events).toEqual([
      { type: "host_reply", attempt: 1, outcome: "stuck", detail: 'item "x" was chosen 3 times', actions: 2 },
    ]);
  });
});
