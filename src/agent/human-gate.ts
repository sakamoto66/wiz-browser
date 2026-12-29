/**
 * Playbook `[person]` (`actor === "human"`) boundary guards.
 * Ensures human checkpoints cannot be bypassed by `done`, `explicit_stop`, prose-only steps,
 * Jev fallback, or Vision `click_box`/`fill_box`.
 */

import type { Action, Plan, PlanStep } from "../core/types.ts";

export interface PendingHumanGate {
  index: number;
  step: PlanStep;
}

const FINALIZING_BOUNDARY_RE =
  /\b(pay|place\s+order|confirm|submit|buy|purchase|book|complete\s+(?:order|payment|purchase|booking)|send|save|delete|approve|authorize|order\s+now|reserve|finish)\b|支払|購入|注文|確定|予約|送信|承認/i;

const SENSITIVE_HUMAN_FIELD_RE =
  /\b(password|passwd|otp|2fa|cvv|cvc|pin|card\s*number|security\s*code|verification\s*code)\b|パスワード|暗証番号|認証コード/i;

const norm = (s: unknown): string =>
  String(s ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

function labelMatchesTarget(label: string, target: string | undefined): boolean {
  if (!target) return false;
  const l = norm(label);
  const t = norm(target);
  if (!l || !t) return false;
  return l === t || l.includes(t) || t.includes(l);
}

/** Returns the next uncompleted `actor === "human"` step at or after `plan.step_cursor`, if any. */
export function pendingHumanStep(plan: Plan): PendingHumanGate | null {
  const steps = plan.steps;
  if (!steps?.length) return null;
  const cursor = plan.step_cursor ?? 0;
  for (let i = cursor; i < steps.length; i++) {
    const step = steps[i];
    if (step.actor === "human" && plan.human_step_done_cursor !== i) {
      return { index: i, step };
    }
  }
  return null;
}

/**
 * True when executing `action` during Jev fallback / Vision would skip past or mutate across
 * an uncompleted `actor === "human"` boundary.
 */
export function crossesHumanBoundary(
  plan: Plan,
  gate: PendingHumanGate,
  action: Action,
  destructiveScore = 0,
): boolean {
  const steps = plan.steps ?? [];
  const cursor = plan.step_cursor ?? 0;
  const currentStep = steps[cursor];
  const label = String(action.label ?? "");
  const kind = String(action.kind ?? "");

  // If the current pre-human step explicitly targets this control, allow completing that pre-human step.
  if (currentStep && currentStep.actor !== "human" && labelMatchesTarget(label, currentStep.target)) {
    return false;
  }

  // Never jump ahead to a target owned by a step after the human gate.
  for (let i = gate.index + 1; i < steps.length; i++) {
    if (labelMatchesTarget(label, steps[i].target)) return true;
  }

  // Never execute a finalizing/destructive click across an uncompleted human gate.
  if (kind === "click" || kind === "click_box") {
    if (destructiveScore >= 0.5 || FINALIZING_BOUNDARY_RE.test(label)) return true;
  }

  // Never fill sensitive human-only fields (password, OTP, card) before a human gate.
  if (kind === "fill" || kind === "fill_box") {
    const fieldText = [action.role, action.type, action.label, action.placeholder].filter(Boolean).join(" ");
    if (SENSITIVE_HUMAN_FIELD_RE.test(fieldText)) return true;
  }

  return false;
}
