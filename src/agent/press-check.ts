/**
 * The gate's confirmation question (press-safety section 5): one Jev `commit_check`, or a refusal
 * when the policy cannot be asked at all.
 */

import type { Action, ControlRef, Page, PressEntry } from "../core/types.ts";
import { COMMIT_CHECK_INSTRUCTIONS, VISION_TARGET_INSTRUCTIONS } from "./action-risk.ts";
import type { Attempt } from "./attempt.ts";
import { ESCALATE } from "./outcomes.ts";
import type { GateHints } from "./press-ref.ts";
import { GateRefused } from "./press-ref.ts";

const COMMIT_OK_MIN = 0.75;

export async function askCommitCheck(
  run: Attempt,
  action: Action,
  page: Page,
  ref: ControlRef,
  hints: GateHints,
  prior: PressEntry | undefined,
  note: string | undefined,
): Promise<void> {
  if (!run.policy.scoreNoul) {
    throw new GateRefused(
      ESCALATE,
      `Held mutating action "${ref.label}": it needs confirmation, but no confirmation can be asked (the policy has no commit_check). Confirm or guide the next step.`,
    );
  }
  const competing = hints.competingLabels ?? [];
  const target = hints.visionTarget;
  const instructions = target
    ? `${COMMIT_CHECK_INSTRUCTIONS} ${VISION_TARGET_INSTRUCTIONS}`
    : COMMIT_CHECK_INSTRUCTIONS;
  const state: Record<string, unknown> = {
    goal: run.plan.goal,
    page: {
      url: String(page.url ?? ""),
      title: String(page.title ?? ""),
      text: String(page.text ?? "").slice(0, 2000),
    },
    proposed_action: `${String(action.kind ?? "")} ${JSON.stringify(ref.label)}${ref.scope ? ` in ${ref.scope}` : ""}`,
    ...(competing.length ? { competing_actions: competing } : {}),
    ...(target
      ? {
          vision_target: {
            asked_for: target.askedFor,
            element: target.element,
            ...(target.hints ? { hints: target.hints } : {}),
          },
        }
      : {}),
    ...(prior
      ? {
          prior_press: {
            state: prior.state,
            changed: prior.changed,
            attempt: prior.attempt,
            call: prior.call,
          },
        }
      : {}),
    ...(note?.trim() ? { host_note: note } : {}),
    ...(run.plan.values?.length ? { values: run.plan.values } : {}),
  };
  const got = await run.policy.scoreNoul(state, [{ key: "commit_ok", instructions }], "commit_check");
  run.throwIfAborted();
  run.flushCalls();
  const ok = got.get("commit_ok") ?? 0;
  const approved = ok >= COMMIT_OK_MIN;
  run.recorder.event("press_gate_check", {
    attempt: run.number,
    target: ref.label,
    commit_ok: Number(ok.toFixed(3)),
    ...(prior ? { prior_seq: prior.seq, prior_state: prior.state } : {}),
    approved,
  });
  if (!approved) {
    const priorText = prior
      ? prior.state === "sent"
        ? " It was already sent once and this press may repeat it."
        : " Its previous result is unknown."
      : "";
    throw new GateRefused(
      ESCALATE,
      `Held uncertain mutating action "${ref.label}" (commit_check=${ok.toFixed(2)}).${priorText} Confirm or guide the next step.`,
    );
  }
}
