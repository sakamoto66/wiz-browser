/** Blur-revert verification after FILL actions so stepper-backed inputs are caught before clicking submit. */

import type { Action, BlurRevertRecord, Page } from "../core/types.ts";
import type { Actor } from "./outcomes.ts";

const PASSWORD_HINT_RE = /password|passwd|パスワード/i;

/**
 * Blurs plain text/number/tel inputs only; skips combobox/autocomplete/datalist fields so popups stay open.
 * Returns "blurred" if blur() ran, "skip" if guarded off, or "none" if no matching active input.
 */
export const LEAVE_AND_BLUR_JS = `(() => {
  const field = document.activeElement;
  if (!field || field.tagName !== "INPUT") return "none";
  if (!["text", "number", "tel"].includes(field.type) || field.list) return "skip";
  const popup = ["aria-autocomplete", "aria-haspopup", "aria-controls", "aria-expanded"];
  if (field.getAttribute("role") === "combobox" || popup.some((name) => field.hasAttribute(name))) return "skip";
  field.blur();
  return "blurred";
})()`;

export interface BlurVerifyResult {
  reverted: boolean;
  page: Page;
  record?: BlurRevertRecord;
}

function isPasswordAction(action: Action): boolean {
  return PASSWORD_HINT_RE.test([action.role, action.type, action.label, action.placeholder].filter(Boolean).join(" "));
}

/**
 * Leaves a newly filled non-combobox field and re-observes the page to verify the typed text stuck.
 * Never reads password values.
 */
export async function blurVerifyAfterFill(
  actor: Pick<Actor, "observe" | "evaluate">,
  filledAction: Action,
  typedText: string,
  step: number,
): Promise<BlurVerifyResult> {
  if (isPasswordAction(filledAction)) {
    return { reverted: false, page: await actor.observe() };
  }

  let blurred = filledAction.role !== "combobox";
  if (blurred && actor.evaluate) {
    try {
      const outcome = await actor.evaluate(LEAVE_AND_BLUR_JS);
      if (outcome === "skip") blurred = false;
    } catch {
      // Ignore evaluation errors if FILL triggered navigation or closed the element.
    }
  }

  const page = await actor.observe();
  if (!blurred) return { reverted: false, page };

  const actions = (page.actions ?? []) as Action[];
  const sameField =
    (filledAction.node !== undefined
      ? actions.find((a) => a.kind === "fill" && a.node === filledAction.node)
      : undefined) ??
    actions.find((a) => a.kind === "fill" && String(a.label ?? "") === String(filledAction.label ?? ""));

  if (!sameField || isPasswordAction(sameField)) {
    return { reverted: false, page };
  }

  const expected = typedText.trim();
  const observed = String(sameField.value ?? "").trim();
  if (observed !== expected) {
    return {
      reverted: true,
      page,
      record: {
        label: String(filledAction.label ?? sameField.label ?? "field"),
        typed: expected.slice(0, 80),
        revertedTo: observed.slice(0, 80),
        step,
      },
    };
  }

  return { reverted: false, page };
}
