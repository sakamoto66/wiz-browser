/**
 * What the run log keeps of a `browser_do` call: the instructions the host agent sent and how the call ended.
 * Typed values are not logged, so where a text repeats one it is replaced by `{label}`.
 */

import type { AgentResult } from "../agent/index.ts";
import { type Mask, masked, masker } from "../core/mask.ts";
import { maskUrls, type Recorder, safeUrl } from "../core/metrics.ts";
import type { Value } from "../core/types.ts";
import type { DoInput } from "./types.ts";

export function maskFor(input: DoInput, planValues: Value[]): Mask {
  const given = (record?: Record<string, string>) =>
    Object.entries(record ?? {}).map(([label, value]) => ({ label, value: String(value) }));
  return masker([...given(input.params), ...given(input.values), ...planValues]);
}

/** `openedUrl` is the page this call opened before the loop ran; distilling turns it into a `goto` step. */
export function recordHostInput(
  recorder: Recorder,
  attempt: number,
  input: DoInput,
  planValues: Value[],
  openedUrl: string | null = null,
): void {
  const mask = maskFor(input, planValues);
  const labels = (record?: Record<string, string>) => (record ? Object.keys(record) : undefined);
  recorder.event("host_input", {
    attempt,
    url: safeUrl(openedUrl) ?? undefined,
    playbook: input.playbook,
    value_labels: labels(input.values),
    param_names: labels(input.params),
    file_labels: labels(input.files),
    checkpoints: input.checkpoints?.map((c) => ({
      expect: masked(c.expect, mask),
      on_fail: c.on_fail,
      reason: masked(c.reason, mask),
    })),
    allow_controls: input.allow_controls?.length ? masked(input.allow_controls, mask) : undefined,
    note: masked(input.note, mask),
    human_done: input.human_done,
    restart: input.restart,
  });
}

export function recordHostReply(
  recorder: Recorder,
  attempt: number,
  input: DoInput,
  planValues: Value[],
  result: AgentResult,
): void {
  recorder.event("host_reply", {
    attempt,
    outcome: result.outcome,
    detail: masked(result.detail, maskFor(input, planValues)),
    actions: result.actions,
  });
}

/** A navigation error repeats the whole address it was given. */
export function recordFailure(
  recorder: Recorder,
  input: DoInput,
  planValues: Value[],
  message: string,
  extra: Record<string, unknown>,
): void {
  recorder.event("error", { message: maskFor(input, planValues)(maskUrls(message)), ...extra });
}
