/** A control the goal asks to press N times is pressed N times in a row: code checks the page between presses, Jev judges after the last. */

import type { Action, Page } from "../core/types.ts";
import type { Attempt } from "./attempt.ts";
import type { ExecuteChoice, runStepExecution } from "./execute.ts";
import { computeLastActionDiff } from "./facts/diff.ts";
import { askedPresses } from "./goal-intent.ts";
import { actionsIn } from "./guards.ts";
import type { Budget } from "./outcomes.ts";
import { controlRefOf, goalHashOf } from "./press-gate.ts";
import type { AgentState } from "./state.ts";

type Step = Awaited<ReturnType<typeof runStepExecution>>;
type Press = (choice: ExecuteChoice, sig: string, by: string) => Promise<Step>;

/** The same control on the new page, or null when anything Jev should see first has happened. */
function sameControl(first: Page, now: Page, pressed: Action): Action | null {
  const diff = computeLastActionDiff(first, now);
  if (diff.urlChanged || diff.tabsDelta || diff.newlyAppearedSigs.length || now.status?.kind === "dialog") return null;
  const named = ((now.actions ?? []) as Action[]).filter(
    (a) => a.kind === "click" && a.label === pressed.label && !a.disabled,
  );
  return named.find((a) => a.node === pressed.node) ?? (named.length === 1 ? named[0] : null);
}

/**
 * Presses the chosen control, then the rest of the presses the goal asks of it without asking Jev in between.
 * A press is never repeated: each one goes through the usual execution and freshness check.
 */
export async function pressAsAsked(
  run: Attempt,
  state: AgentState,
  budget: Budget,
  choice: ExecuteChoice,
  sig: string,
  press: Press,
): Promise<Step> {
  const { kind, label: raw } = choice.action;
  const label = String(raw ?? "");
  if (kind === "click" && !state.pressCounts.has(label)) {
    state.pressCounts.set(label, await askedPresses(run.policy, label, run.plan.goal));
    run.throwIfAborted();
  }
  const askedCount = kind === "click" ? (state.pressCounts.get(label) ?? 0) : 0;
  if (askedCount > 0) {
    state.ledger?.registerAsked(
      controlRefOf(choice.action, run.page),
      String(run.page.url ?? "").split("#")[0],
      goalHashOf(run.plan.goal),
      askedCount,
      (run.page.actions ?? []) as Action[],
    );
  }
  const asked = kind === "click" ? (state.pressCounts.get(label) ?? 0) : 0;
  const first = await press(choice, sig, run.policy.name);
  if (!asked || first.refusedResult) return first;

  const start = run.history.length - 1;
  let [last, progressed] = [first, first.progressed];
  while (
    (state.presses.get(sig) ?? 0) < asked &&
    !state.barred(label) &&
    actionsIn(run.history, run.number).length < budget.maxActions
  ) {
    const next = sameControl(first.before, last.page, choice.action);
    if (!next) break;
    run.page = last.page;
    last = await press({ ...choice, action: next }, sig, "counted_press");
    if (last.refusedResult) return last;
    progressed ||= last.progressed;
  }
  // Once the control has visibly worked in this run, a press that left the screen as it was is not a failed one to
  // the stop guards. A control that never changed anything still stops them.
  if (state.clickedOnce.has(`${String(first.before.url ?? "")}|${sig}`))
    for (const ran of run.history.slice(start)) ran.counted = true;
  return { page: last.page, before: first.before, progressed };
}
