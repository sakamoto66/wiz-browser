/** The agent loop: Layer 1 (facts/diff/candidates) -> Layer 2 (Jev) -> Layer 3 (fast-path/scans/arbiter). */

import type { Recorder } from "../core/metrics.ts";
import { type Action, type Page, type Plan, type Policy, StalePage } from "../core/types.ts";
import { verifyCommitWithJev } from "./action-risk.ts";
import { decideWithArbiter } from "./arbiter.ts";
import { Attempt, needsValue, pauseForHumanGate, routeZonesIfLarge, throwIfAborted } from "./attempt.ts";
import { detectVisualIntent } from "./auto-visual.ts";
import { tryAuxNeedsValue } from "./aux-luna.ts";
import { type AuxVisualOutcome, runAuxReplanStep } from "./aux-visual.ts";
import { DeadEnd } from "./dead-end.ts";
import { Decline } from "./decline.ts";
import { runDoneGate } from "./done-gate.ts";
import { type ExecuteChoice, noteDropped, noteRefused, runStepExecution } from "./execute.ts";
import { buildAllUsableCandidates, selectBalancedCandidates } from "./facts/candidates.ts";
import { actionSig, computeLastActionDiff } from "./facts/diff.ts";
import { extractDomFacts } from "./facts/dom-facts.ts";
import { runFastPathIfReady } from "./fast-path.ts";
import { asksSeparateJobs, DO_NOT_SUBMIT_RE, notePressCounts } from "./goal-intent.ts";
import { executed, stopReason } from "./guards.ts";
import { crossesHumanBoundary, pendingHumanStep } from "./human-gate.ts";
import {
  type Actor,
  type AgentOptions,
  type AgentResult,
  ATTEMPT_BUDGET,
  BLOCKED,
  Budget,
  REPEATED_CLICK,
  STUCK,
} from "./outcomes.ts";
import { runPlaybookStepIfReady } from "./playbook-runner.ts";
import { pressAsAsked } from "./press-run.ts";
import { refusal } from "./readonly.ts";
import { runPrePerceptionScans } from "./scans.ts";
import { AgentState } from "./state.ts";
import { evaluateGlobalStopIf, recoverFromStuck } from "./stop-if.ts";
import { ValueGuard } from "./value-guard.ts";
import { VisionFallback } from "./vision-fallback.ts";

const MAX_WALL_MS = 180_000;
const OPERABLE = new Set(["click", "hover", "fill", "select", "upload"]);
const DESTRUCTIVE_RE = /\b(delete|erase|purge|remove|destroy|cancel|unsubscribe|sign\s*in|log\s*in)\b/i;

/** Runs one agent attempt until a terminal AgentResult is produced. */
export async function runAgent(
  browser: Actor,
  policy: Policy,
  plan: Plan,
  recorder: Recorder,
  budget: Budget = new Budget(),
  options: AgentOptions = {},
): Promise<AgentResult> {
  const started = performance.now();
  throwIfAborted(options.signal);
  const initialPage = options.page || (await browser.observe());
  throwIfAborted(options.signal);

  if (plan.attempt_started_ts === undefined) plan.attempt_started_ts = (options.now ?? Date.now)();
  const run = new Attempt({
    browser,
    policy,
    plan,
    recorder,
    history: options.history ?? [],
    onChange: options.onChange ?? (() => {}),
    onDecision: options.onDecision,
    started,
    page: initialPage,
    decisions: options.decisions ?? 0,
    signal: options.signal,
    aux: options.aux,
    stepTraces: options.stepTraces,
    checkItems: options.checkItems,
    downloads: options.downloads,
  });
  const [state, runDecline, runDeadEnd] = [new AgentState(), new Decline(run), new DeadEnd(run)];
  const auxTriedFields = new Set<string>();
  const replanState = { count: 0, lastStep: 0, sameUrlSteps: 0, lastUrl: "" };
  const [vision, ro, valueGuard] = [new VisionFallback(), options.readOnly ?? null, new ValueGuard()];
  const [allValues, startUrl] = [[...(plan.values ?? []), ...(plan.files ?? [])], String(initialPage.url ?? "")];
  const refuse = ro ? (a: Action) => refusal(a, ro) : null;
  let [prevPage, verifyRejections, step] = [null as Page | null, 0, 0];

  const reobserve = async () => {
    prevPage = run.page;
    run.page = await browser.observe();
    run.throwIfAborted();
    run.onChange(run.page);
  };
  const execStep = (c: ExecuteChoice, sig: string, by: string) =>
    runStepExecution(run, state, c, sig, step, by, allValues, options);
  const visCtx = { vision, readOnly: ro, memory: options.memory, screenshots: options.screenshots };
  const handleVis = (o: AuxVisualOutcome) => {
    if (o.beforePage) prevPage = o.beforePage;
    return o;
  };
  const recoverStuck = async (reason: string): Promise<AgentResult | "retry"> => {
    const out = await recoverFromStuck(run, state, visCtx, reason);
    if (out.beforePage) prevPage = out.beforePage;
    return out.retry ? "retry" : (out.result as AgentResult);
  };

  while (true) {
    run.throwIfAborted();
    if (performance.now() - started >= MAX_WALL_MS) return run.finish(ATTEMPT_BUDGET, "wall-clock budget exceeded");
    step += 1;

    const stop = stopReason(run.history, run.page, run.number, budget, run.decisions);
    if (stop) {
      if (stop[0] !== STUCK) return run.finish(stop[0], stop[1]);
      const rec = await recoverStuck(stop[1]);
      if (rec !== "retry") return rec;
      continue;
    }

    let attemptedChoice: ExecuteChoice | null = null;
    try {
      if (step > 1 && !(await browser.fresh(run.page))) {
        run.page = await browser.observe();
        run.throwIfAborted();
        run.onChange(run.page);
      }
      const stopGuard = await evaluateGlobalStopIf(run, options, "observe");
      if (stopGuard.done) return stopGuard.done;

      const pageUrl = String(run.page.url ?? "");
      state.cycles.observe(run.page);

      const [diff, allActions] = [computeLastActionDiff(prevPage, run.page), (run.page.actions ?? []) as Action[]];
      const { newlyAppearedSigs, noEffectCount, revertedFillLabels } = state;
      const usable = buildAllUsableCandidates(
        allActions,
        plan.goal,
        newlyAppearedSigs,
        noEffectCount,
        revertedFillLabels,
      );
      let candidates = selectBalancedCandidates(usable, plan.goal, 34);
      const ctx = {
        state,
        actor: browser,
        lastActionDiff: prevPage ? diff : undefined,
        serviceFacts: plan.service?.facts,
      };
      const facts = await extractDomFacts({ page: run.page, goal: plan.goal, candidates, ...ctx });
      run.throwIfAborted();

      const noOps =
        executed(run.history).length === 0 &&
        facts.unseenCanvases === 0 &&
        !allActions.some((a) => OPERABLE.has(String(a.kind ?? "")));
      if (noOps && (await runDeadEnd.leaves())) {
        prevPage = null;
        continue;
      }

      const onAttemptedChoice = (c: ExecuteChoice) => {
        attemptedChoice = c;
      };
      const fp = await runFastPathIfReady({
        run,
        state,
        prevPage,
        facts,
        startUrl,
        step,
        separateJobs: () => asksSeparateJobs(policy, plan.goal, state),
        refuse,
        reobserve,
        execStep,
        onAttemptedChoice,
      });
      if (fp.done) return fp.done;
      if (fp.handled) {
        if (fp.page && fp.before) [run.page, prevPage] = [fp.page, fp.before];
        continue;
      }

      const pbStep = await runPlaybookStepIfReady({
        run,
        state,
        options,
        refuse,
        reobserve,
        execStep,
        onAttemptedChoice,
      });
      if (pbStep.done) return pbStep.done;
      if (pbStep.handled) {
        if (pbStep.page && pbStep.before) [run.page, prevPage] = [pbStep.page, pbStep.before];
        continue;
      }

      const scanOut = await runPrePerceptionScans(run, state, step, options.allowedDomains, refuse);
      if (scanOut && "done" in scanOut) return scanOut.done;
      if (scanOut?.reobserve) {
        await reobserve();
        continue;
      }

      const visualIntent = await detectVisualIntent(policy, plan.goal, state, facts.unseenCanvases);
      run.throwIfAborted();
      run.flushCalls();

      const hintsBefore = run.tacticalHints.length;
      const rep = handleVis(await runAuxReplanStep(run, state, replanState, visCtx, pageUrl, step, noEffectCount));
      if (run.tacticalHints.length > hintsBefore) auxTriedFields.clear();
      if (rep.done) return rep.done;
      if (rep.retry) continue;

      run.bumpDecisions();
      if (usable.length > 34 && policy.scoreZones) candidates = await routeZonesIfLarge(run, usable, step);
      const doNotSubmit = DO_NOT_SUBMIT_RE.test(plan.goal);
      const attemptHistory = run.history.filter((h) => (h.attempt ?? 1) === run.number);
      const perception = await policy.perceive({
        goal: plan.goal,
        page: run.page,
        facts,
        candidates,
        history: attemptHistory,
        values: plan.values ?? [],
        files: plan.files,
        goalAllowsDestructive: DESTRUCTIVE_RE.test(plan.goal),
        doNotSubmit,
        notes: plan.notes,
        instructions: run.activePlan().instructions,
      });
      await notePressCounts(policy, plan.goal, candidates, state);
      run.throwIfAborted();
      run.flushCalls();

      const numericMismatch = valueGuard.currentMismatch(run.page, plan.values ?? []);
      const decision = decideWithArbiter(perception, facts, candidates, state, plan, {
        doNotSubmit,
        needsVisual: visualIntent.needsVisual,
        pageUrl,
        allActions,
        numericMismatch,
      });
      const top = decision.rankedPreview?.[0];
      recorder.metric({
        type: "perceive",
        attempt: run.number,
        step,
        goal_done: perception.goalDone,
        has_blocker: perception.hasBlocker,
        candidates: candidates.length,
        top_key: top?.key ?? null,
        top_score: top?.score ?? decision.score,
        margin: decision.margin,
      });

      const chosenCandidate = decision.candidate ?? null;
      const fillText = decision.text ?? null;

      if (decision.kind === "done") {
        const doneOut = await runDoneGate({
          run,
          state,
          options,
          visCtx,
          needsVisual: visualIntent.needsVisual,
          unseenCanvases: facts.unseenCanvases,
          reason: decision.reason,
          verifyRejections,
        });
        verifyRejections = doneOut.verifyRejections;
        if (doneOut.beforePage) prevPage = doneOut.beforePage;
        if (doneOut.done) return doneOut.done;
        if (doneOut.retry) continue;
      }
      if (decision.kind === "vision_fallback") {
        const rec = await recoverStuck(decision.reason);
        if (rec !== "retry") return rec;
        continue;
      }
      if (decision.kind === "decline") {
        const declined = await runDecline.choose();
        run.throwIfAborted();
        if (!declined)
          return run.finish(facts.activeDialog || perception.hasBlocker >= 0.6 ? BLOCKED : STUCK, decision.reason);
        attemptedChoice = declined;
      } else if (decision.kind === "needs_value" && chosenCandidate?.raw) {
        const raw = chosenCandidate.raw;
        const generated = await tryAuxNeedsValue(run, pageUrl, raw, auxTriedFields);
        if (!generated) return needsValue(run, raw, allActions);
        attemptedChoice = {
          operation: String(raw.kind ?? "FILL").toUpperCase(),
          action: raw,
          text: generated,
          confidence: Number((decision.score / 4).toFixed(3)),
        };
      } else if (decision.kind === "stuck") {
        if (decision.reason === REPEATED_CLICK) {
          recorder.event("repeat_refused", { attempt: run.number, step });
          return run.finish(STUCK, REPEATED_CLICK);
        }
        const rec = await recoverStuck(decision.reason);
        if (rec !== "retry") return rec;
        continue;
      }

      if (!attemptedChoice) {
        if (!chosenCandidate) return run.finish(STUCK, decision.reason);
        attemptedChoice = {
          operation: String(chosenCandidate.raw.kind ?? "ACT").toUpperCase(),
          action: chosenCandidate.raw,
          text: fillText,
          confidence: Number((decision.score / 4).toFixed(3)),
        };
      }

      const pendingHuman = pendingHumanStep(run.plan);
      const destScore = chosenCandidate ? (perception.destructive.get(chosenCandidate.key) ?? 0) : 0;
      if (pendingHuman && crossesHumanBoundary(run.plan, pendingHuman, attemptedChoice.action, destScore)) {
        return pauseForHumanGate(run, pendingHuman, "playbook_human_boundary");
      }
      const guarded = valueGuard.checkClick(run, attemptedChoice.action);
      if (guarded === "refused") continue;
      if (guarded) return guarded;
      if (decision.needsCommitCheck && chosenCandidate) {
        const chk = await verifyCommitWithJev(run, chosenCandidate, step, decision.score, decision.competingCommits);
        if (!chk.approved && chk.escalate) return chk.escalate;
      }
      const sig = chosenCandidate ? chosenCandidate.sig : actionSig(attemptedChoice.action);
      const res = await pressAsAsked(run, state, budget, attemptedChoice, sig, execStep);
      if (res.refusedResult) return res.refusedResult;
      run.page = res.page;
      prevPage = res.before;
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (error instanceof StalePage) {
        const observed = run.page;
        run.page = await browser.observe();
        run.throwIfAborted();
        if (attemptedChoice) noteRefused(recorder, run.history, attemptedChoice, error, observed, run.page, run.number);
        else noteDropped(recorder, run.number, null, error.message, error.changed.length ? error.changed : undefined);
        run.onChange(run.page);
        continue;
      }
      const failed = run.failure(error);
      if (failed) return failed;
      throw error;
    } finally {
      run.flushCalls();
    }
  }
}
