/**
 * The one completion exit (docs/design/completion-contract.md, stage 2).
 *
 * Every path that wants to report the goal done — Jev's `goal_done`, a list scan or drilldown,
 * an auxiliary/Vision answer, a goal's `Stop when … is shown`, or a Playbook running out of
 * steps — hands a claim to `complete()`. Only this module creates a `GOAL_REPORTED` result;
 * the claim is a declaration, and it finishes only when no obligation remains, checked in
 * design order: an uncertain change (1), a person's step (2), steps still to run (3), a list
 * that had to be read whole (5), the final checkpoints and their `warn`s (6), and — for the
 * Jev path only, as before — the visual check (7), supplied by the caller as `visualGate`.
 *
 * Stage 2 keeps two scopes unchanged: the change obligation (4) still guards only the
 * auxiliary/Vision claims in `aux-visual.ts`, and obligation 1 still reads the plan's
 * `uncertain_attempt` mark until the press-safety ledger lands. `verified` freshness is
 * stage 3 and is not judged here.
 */

import type { Page, PlanStep } from "../core/types.ts";
import { coverageNotes } from "../scans/coverage.ts";
import { type Attempt, pauseForHumanGate } from "./attempt.ts";
import { runFinalCheckpoints } from "./checkpoint.ts";
import { warnedEnd } from "./checkpoint-warnings.ts";
import { withSkipped } from "./goal-intent.ts";
import { pendingHumanStep } from "./human-gate.ts";
import { type AgentOptions, type AgentResult, CHECK_FAILED, ESCALATE, GOAL_REPORTED, UNCERTAIN } from "./outcomes.ts";
import { applyJump, stopForStep, traceBase } from "./playbook-control.ts";
import type { AgentState } from "./state.ts";

/** The visual gate's answer, at obligation 7: pass (maybe with more result fields), retry, or a terminal result. */
export interface VisualGateOutcome {
  ok?: boolean;
  retry?: boolean;
  done?: AgentResult;
  detail?: string | null;
  extra?: Partial<AgentResult>;
  beforePage?: Page;
}

/** A declaration that the goal is done. Handed to `complete()`; creating the result is its job alone. */
export interface CompletionClaim {
  run: Attempt;
  state: AgentState;
  options: AgentOptions;
  detail: string | null;
  extra?: Partial<AgentResult>;
  /** Completions already sent back to work on, shared across claimers within the attempt. */
  verifyRejections?: number;
  /** Obligation 7. Only the Jev `goal_done` path passes one in stage 2. */
  visualGate?: () => Promise<VisualGateOutcome>;
}

export interface CompletionOutcome {
  /** Terminal result: `GOAL_REPORTED`, or the outcome of the obligation that remained. */
  done?: AgentResult;
  /** The claim was refused and the run goes on working. */
  retry?: boolean;
  verifyRejections: number;
  beforePage?: Page;
}

const MAX_STEP_REJECTIONS = 2;

export async function complete(claim: CompletionClaim): Promise<CompletionOutcome> {
  const { run, state, options } = claim;
  let verifyRejections = claim.verifyRejections ?? state.verifyRejections;
  const done = (result: AgentResult, beforePage?: Page): CompletionOutcome => ({
    done: result,
    verifyRejections,
    beforePage,
  });

  // Obligation 1: no change of unknown result in this attempt. The plan's `uncertain_attempt` mark
  // (judged as at session entry) and the press ledger both count; a mark from an earlier attempt
  // was already answered by a restart.
  const uncertainEntry = (e: { state?: string; attempt?: number; step?: number }): boolean =>
    e.attempt === run.number &&
    (e.state === "unknown" || e.state === "pending") &&
    // A playbook step the cursor has passed will not be pressed again; its trace already records it.
    !(e.step !== undefined && e.step < (run.plan.step_cursor ?? 0));
  const ledgerUncertain =
    (run.plan.press_ledger?.entries ?? []).some(uncertainEntry) || (state.ledger?.entries ?? []).some(uncertainEntry);
  if (ledgerUncertain || (run.plan.uncertain_attempt !== undefined && run.plan.uncertain_attempt === run.number)) {
    return done(
      run.finish(
        UNCERTAIN,
        "The last change may or may not have happened, so completion cannot be reported. Check whether it went through before going on.",
      ),
    );
  }

  // Obligation 2: a person's step is done.
  const pendingHuman = pendingHumanStep(run.plan);
  if (pendingHuman) {
    return done(pauseForHumanGate(run, pendingHuman, "playbook_human_done_gate"));
  }

  // Obligation 3: no step the run still has to execute remains.
  const stepsOutcome = settleRemainingSteps(run, state, verifyRejections);
  if (stepsOutcome.done) return done(stepsOutcome.done);
  if (stepsOutcome.retry) return { retry: true, verifyRejections: stepsOutcome.verifyRejections };
  verifyRejections = stepsOutcome.verifyRejections;

  // Obligation 5: a list this goal had to read whole was read whole, by its saved Coverage.
  const unread = unreadRequiredList(run);
  if (unread) {
    const notes = coverageNotes(unread.coverage)
      .map((note, i) => `${unread.coverage.reasons[i]}: ${note}`)
      .join("; ");
    return done(
      run.finish(
        ESCALATE,
        `The list at ${unread.url} was not read to its end (${notes}; ${unread.coverage.rows} rows on ${unread.coverage.pages} page(s)), so the goal cannot be reported done on a partial list.`,
        claim.extra?.list ? { list: claim.extra.list } : {},
      ),
    );
  }

  // Obligation 6: the final checkpoints pass, and no `warn` is left unmet.
  if (run.plan.checkpoints?.length) {
    const final = await runFinalCheckpoints(run, options, verifyRejections);
    if (final.done) return done(final.done);
    if (final.retry) {
      state.verifyRejections = final.rejections;
      run.tacticalHints.push(`Verification rejected premature completion: ${final.retry}`);
      run.pushNote("verify", "CHECKPOINT", final.retry);
      return { retry: true, verifyRejections: final.rejections };
    }
    verifyRejections = final.rejections;
  }
  const warned = warnedEnd(run.plan);
  if (warned) return done(run.finish(warned.outcome, warned.detail));

  // Obligation 7: the visual check, where the claimer asked for one (the Jev path in stage 2).
  let detail = claim.detail;
  let extra = claim.extra ?? {};
  if (claim.visualGate) {
    const gate = await claim.visualGate();
    run.throwIfAborted();
    if (gate.done) return done(gate.done, gate.beforePage);
    if (gate.retry) return { retry: true, verifyRejections, beforePage: gate.beforePage };
    if (gate.detail !== undefined) detail = gate.detail;
    if (gate.extra) extra = { ...extra, ...gate.extra };
  }

  const mergedExtra =
    !extra.extracted && state.scannedSectionData ? { ...extra, extracted: state.scannedSectionData } : extra;
  return done(run.finish(GOAL_REPORTED, withSkipped(detail, state.signInBlockedUrls), mergedExtra));
}

/**
 * The saved Coverage that still blocks completion: this goal needed every row, and the reading
 * stopped short. Only lowest-price, collect, and filtered drilldown scans save `requires_all`;
 * read-only readings (read_list, reviews/orders sections) finish done with `complete: false`.
 */
function unreadRequiredList(run: Attempt) {
  return (run.plan.list_coverage ?? []).find(
    (entry) => entry.goal === run.plan.goal && entry.requires_all && !entry.coverage.complete,
  );
}

function isControlStep(step: PlanStep): boolean {
  return step.action === "checkpoint" || step.action === "stop" || step.action === "branch";
}

/**
 * The next step that still has to run: the cursor step itself when it is a control step or an
 * action Jev was not already handed (a `jev_fallback` trace means the step is Jev's to finish,
 * like a prose step), else the first later control, action, or next-phase step. Prose steps
 * alone never block completion.
 */
function findBlockingStep(run: Attempt, steps: PlanStep[], cursor: number): { index: number; step: PlanStep } | null {
  const current = steps[cursor];
  if (!current) return null;
  if (isControlStep(current)) return { index: cursor, step: current };
  for (let i = cursor + 1; i < steps.length; i += 1) {
    const step = steps[i];
    if (
      isControlStep(step) ||
      step.action ||
      (step.phase_index !== undefined && (current.phase_index === undefined || step.phase_index > current.phase_index))
    ) {
      return { index: i, step };
    }
  }
  if (current.action && !run.stepTraces.some((t) => t.index === cursor && t.mode === "jev_fallback")) {
    return { index: cursor, step: current };
  }
  return null;
}

/** Obligation 3, with its two ways of going on: advance a prose step to the next one, or send the claim back (twice at most). */
function settleRemainingSteps(
  run: Attempt,
  state: AgentState,
  verifyRejections: number,
): { done?: AgentResult; retry?: boolean; verifyRejections: number } {
  const steps = run.plan.steps;
  const cursor = run.plan.step_cursor ?? 0;
  if (!steps?.length || cursor >= steps.length) return { verifyRejections };
  const blocking = findBlockingStep(run, steps, cursor);
  if (!blocking) return { verifyRejections };
  const current = steps[cursor];
  if (!current.action && current.actor !== "human") {
    if (!run.stepTraces.some((t) => t.index === cursor)) {
      run.stepTraces.push({ ...traceBase(cursor, current), mode: "jev_fallback" });
    }
    const jump = applyJump(run.plan, steps, cursor, current.next);
    if (jump === "$stop") return { done: stopForStep(run, cursor, current), verifyRejections };
    const nextCursor = run.plan.step_cursor ?? cursor + 1;
    const nextStep = steps[nextCursor];
    if (nextStep) {
      const msg = `Step #${cursor + 1} (${current.what}) completed; remaining step #${nextCursor + 1} (${nextStep.what}) must run before finishing.`;
      run.pushNote("verify", "PHASE_ADVANCE", msg);
      if (!isControlStep(nextStep)) {
        run.tacticalHints.push(`Proceed to next step: ${nextStep.what}`);
      }
      return { retry: true, verifyRejections };
    }
    return { verifyRejections };
  }
  const msg = `Remaining step #${blocking.index + 1} (${blocking.step.what}) has not completed yet.`;
  if (verifyRejections >= MAX_STEP_REJECTIONS) {
    return {
      done: run.finish(CHECK_FAILED, `Premature completion rejected: ${msg}`),
      verifyRejections,
    };
  }
  const rejections = verifyRejections + 1;
  state.verifyRejections = rejections;
  run.tacticalHints.push(`Cannot finish yet: ${msg}`);
  run.pushNote("verify", "STEPS_INCOMPLETE", msg);
  return { retry: true, verifyRejections: rejections };
}
