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
        checklist: [{ id: "a100000", what: "下限が100000", done_when: "url:pdf_pr=100000-", requires: ["b"] }],
        note: "100000 の次に (1.5) を入れる",
      },
      [{ label: "メモ", value: "(1.5)" }],
    );

    expect(events[0]).toMatchObject({
      type: "host_input",
      value_labels: ["価格設定", "数量"],
      param_names: ["price_min"],
      checklist: [{ id: "a100000", what: "下限が{price_min}", done_when: "url:pdf_pr={price_min}-", requires: ["b"] }],
      note: "{price_min} の次に {メモ} を入れる",
    });
  });

  it("leaves a value that is only part of a longer word or number", () => {
    const { events, recorder } = fakeRecorder();

    recordHostInput(recorder, 1, { values: { box: "on", size: "16" }, note: "done in 2016: 16GB, on" }, []);

    expect(events[0]).toMatchObject({ note: "done in 2016: {size}GB, {box}" });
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
