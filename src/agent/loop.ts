/** The agent loop: Layer 1 (facts/diff/candidates) -> Layer 2 (Jev) -> Layer 3 (fast-path/scans/arbiter). */

import type { Recorder } from "../core/metrics.ts";
import { type Action, type Page, type Plan, type Policy, StalePage } from "../core/types.ts";
import { decideWithArbiter } from "./arbiter.ts";
import { Attempt, needsValue, routeZonesIfLarge, throwIfAborted } from "./attempt.ts";
import { detectVisualIntent } from "./auto-visual.ts";
import { tryAuxNeedsValue } from "./aux-luna.ts";
import { DeadEnd } from "./dead-end.ts";
import { Decline } from "./decline.ts";
import { recoverFromStuck, runDoneGate, runReplanWithGate } from "./done-gate.ts";
import { type ExecuteChoice, noteDropped, noteRefused, runStepExecution } from "./execute.ts";
import { buildAllUsableCandidates, selectBalancedCandidates } from "./facts/candidates.ts";
import { actionSig, computeLastActionDiff } from "./facts/diff.ts";
import { extractDomFacts } from "./facts/dom-facts.ts";
import { runFastPathIfReady } from "./fast-path.ts";
import { asksSeparateJobs, DO_NOT_SUBMIT_RE, notePressCounts } from "./goal-intent.ts";
import { executed, stopReason } from "./guards.ts";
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
import { evaluateGlobalStopIf } from "./stop-if.ts";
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
    ...options,
    browser,
    policy,
    plan,
    recorder,
    started,
    page: initialPage,
    history: options.history ?? [],
    onChange: options.onChange ?? (() => {}),
    decisions: options.decisions ?? 0,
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
  const recoverStuck = async (reason: string): Promise<AgentResult | "retry"> => {
    const out = await recoverFromStuck(run, state, visCtx, reason, options);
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
      const usable = buildAllUsableCandidates(
        allActions,
        plan.goal,
        state.newlyAppearedSigs,
        state.noEffectCount,
        state.revertedFillLabels,
      );
      let candidates = selectBalancedCandidates(usable, plan.goal, 34);
      const facts = await extractDomFacts({
        page: run.page,
        goal: plan.goal,
        candidates,
        state,
        actor: browser,
        lastActionDiff: prevPage ? diff : undefined,
        serviceFacts: plan.service?.facts,
      });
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
      const applyEarly = (r: { done?: AgentResult; handled?: boolean; page?: Page; before?: Page }) => {
        if (r.handled && r.page && r.before) [run.page, prevPage] = [r.page, r.before];
        return r.done ?? (r.handled ? "continue" : null);
      };
      const fp = applyEarly(
        await runFastPathIfReady({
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
          options,
        }),
      );
      if (fp === "continue") continue;
      if (fp) return fp;

      const pb = applyEarly(
        await runPlaybookStepIfReady({ run, state, options, refuse, reobserve, execStep, onAttemptedChoice }),
      );
      if (pb === "continue") continue;
      if (pb) return pb;

      const scanOut = await runPrePerceptionScans(run, state, step, options, refuse);
      if (scanOut && "done" in scanOut) return scanOut.done;
      if (scanOut?.reobserve) {
        await reobserve();
        continue;
      }

      const visualIntent = await detectVisualIntent(policy, plan.goal, state, facts.unseenCanvases);
      run.throwIfAborted();
      run.flushCalls();

      const hintsBefore = run.tacticalHints.length;
      const rep = await runReplanWithGate({
        run,
        state,
        options,
        replanState,
        visCtx,
        pageUrl,
        step,
        verifyRejections,
      });
      verifyRejections = rep.verifyRejections;
      if (rep.beforePage) prevPage = rep.beforePage;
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
        allowedDomains: options.allowedDomains,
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

      const [chosenCandidate, fillText] = [decision.candidate ?? null, decision.text ?? null];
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

      const dest = chosenCandidate ? (perception.destructive.get(chosenCandidate.key) ?? 0) : 0;
      const pre = await valueGuard.guardBeforeExecute(
        run,
        attemptedChoice,
        decision,
        step,
        pageUrl,
        allActions,
        auxTriedFields,
        dest,
        refuse,
      );
      if (pre.kind === "refused") continue;
      if (pre.kind === "done") return pre.result;
      attemptedChoice = pre.choice;
      const sig =
        chosenCandidate && pre.choice.action === chosenCandidate.raw
          ? chosenCandidate.sig
          : actionSig(pre.choice.action);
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
