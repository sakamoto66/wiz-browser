/** The agent loop: Layer 1 (facts/diff/candidates) -> Layer 2 (Jev) -> Layer 3 (fast-path/scans/arbiter). */

import type { Recorder } from "../core/metrics.ts";
import { type Action, type Page, type Plan, type Policy, StalePage } from "../core/types.ts";
import { decideWithArbiter } from "./arbiter.ts";
import { Attempt, finalizeDone, needsValue, routeZonesIfLarge, throwIfAborted } from "./attempt.ts";
import { answerVisualQuestion, detectVisualIntent, verifyVisualGoalDone } from "./auto-visual.ts";
import { tryAuxNeedsValue } from "./aux-luna.ts";
import { type AuxVisualOutcome, runAuxReplanStep, runAuxVisualDoneCheck, runAuxVisualStuck } from "./aux-visual.ts";
import { DeadEnd } from "./dead-end.ts";
import { Decline } from "./decline.ts";
import { type ExecuteChoice, noteDropped, noteRefused, runStepExecution } from "./execute.ts";
import { buildAllUsableCandidates, selectBalancedCandidates } from "./facts/candidates.ts";
import { actionSig, computeLastActionDiff } from "./facts/diff.ts";
import { extractDomFacts } from "./facts/dom-facts.ts";
import { evaluateFastPath } from "./fast-path.ts";
import { asksSeparateJobs, DO_NOT_SUBMIT_RE, notePressCounts } from "./goal-intent.ts";
import { executed, stopReason } from "./guards.ts";
import {
  type Actor,
  type AgentOptions,
  type AgentResult,
  ATTEMPT_BUDGET,
  BLOCKED,
  Budget,
  GOAL_REPORTED,
  STUCK,
} from "./outcomes.ts";
import { pressAsAsked } from "./press-run.ts";
import { refusal } from "./readonly.ts";
import { runPrePerceptionScans } from "./scans.ts";
import { AgentState } from "./state.ts";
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

  const runBase = { browser, policy, plan, recorder, history: options.history ?? [] };
  const runOpts = { onChange: options.onChange ?? (() => {}), onDecision: options.onDecision, started };
  const run = new Attempt({
    ...runBase,
    ...runOpts,
    page: initialPage,
    decisions: options.decisions ?? 0,
    signal: options.signal,
    aux: options.aux,
  });
  const [state, runDecline, runDeadEnd] = [new AgentState(), new Decline(run), new DeadEnd(run)];
  const auxTriedFields = new Set<string>();
  const replanState = { count: 0, lastStep: 0, sameUrlSteps: 0, lastUrl: "" };
  const [vision, ro] = [new VisionFallback(), options.readOnly ?? null];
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
  const tryVision = async (): Promise<{ done?: AgentResult; ok?: boolean }> => {
    const v = await vision.recover(run, state, {
      readOnly: ro,
      memory: options.memory,
      screenshots: options.screenshots,
    });
    if (v?.result) return { done: v.result };
    if (v?.beforePage) {
      prevPage = v.beforePage;
      return { ok: true };
    }
    return {};
  };
  const visCtx = { vision, readOnly: ro, memory: options.memory, screenshots: options.screenshots };
  const handleVis = (o: AuxVisualOutcome) => {
    if (o.beforePage) prevPage = o.beforePage;
    return o;
  };
  const recoverStuck = async (reason: string): Promise<AgentResult | "retry"> => {
    const v = await tryVision();
    if (v.done) return v.done;
    if (v.ok) return "retry";
    const av = handleVis(await runAuxVisualStuck(run, state, visCtx));
    if (av.done) return av.done;
    if (av.retry) return "retry";
    const visualAns = await answerVisualQuestion(run, state, run.page);
    if (visualAns) return finalizeDone(run, state, "visual_goal_answer", { visual: visualAns });
    return run.finish(STUCK, reason);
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

      const fpCtx = { browser, page: run.page, prevPage, facts, goal: plan.goal, startUrl, step };
      const fp = await evaluateFastPath({
        ...fpCtx,
        signInBlockedUrls: state.signInBlockedUrls,
        separateJobs: () => asksSeparateJobs(policy, plan.goal, state),
        refuse,
        recorder,
        attempt: run.number,
      });
      run.throwIfAborted();
      if (fp.rule === "sign_in_back_to_start") state.noteWall();
      if (fp.handled) {
        const m = { type: "fast_path" as const, attempt: run.number, step, rule: fp.rule ?? "unknown" };
        recorder.metric({ ...m, ...(fp.outcome ? { outcome: fp.outcome } : {}) });
        if (fp.outcome === GOAL_REPORTED) return finalizeDone(run, state, fp.detail ?? null);
        if (fp.outcome) return run.finish(fp.outcome, fp.detail ?? null);
        if (fp.reobserve) {
          if (fp.historyLabel) run.pushNote("recovery", "FAST_PATH", fp.historyLabel, fp.pageChanged ?? true);
          await reobserve();
          continue;
        }
        if (fp.action) {
          const op = String(fp.action.kind ?? "ACT").toUpperCase();
          attemptedChoice = { operation: op, action: fp.action, text: fp.text ?? null, confidence: 1 };
          const res = await execStep(attemptedChoice, actionSig(fp.action), "fast_path");
          if (res.refusedResult) return res.refusedResult;
          [run.page, prevPage] = [res.page, res.before];
          continue;
        }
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
      const reqA = {
        goal: plan.goal,
        page: run.page,
        facts,
        candidates,
        history: attemptHistory,
        values: plan.values ?? [],
      };
      const reqB = {
        files: plan.files,
        goalAllowsDestructive: DESTRUCTIVE_RE.test(plan.goal),
        doNotSubmit,
        notes: plan.notes,
      };
      const perception = await policy.perceive({ ...reqA, ...reqB, instructions: run.activePlan().instructions });
      await notePressCounts(policy, plan.goal, candidates, state);
      run.throwIfAborted();
      run.flushCalls();

      const decision = decideWithArbiter(perception, facts, candidates, state, plan, {
        doNotSubmit,
        needsVisual: visualIntent.needsVisual,
        pageUrl,
        allActions,
      });
      const top = decision.rankedPreview?.[0];
      const pm = {
        type: "perceive" as const,
        attempt: run.number,
        step,
        goal_done: perception.goalDone,
        has_blocker: perception.hasBlocker,
      };
      recorder.metric({
        ...pm,
        candidates: candidates.length,
        top_key: top?.key ?? null,
        top_score: top?.score ?? decision.score,
        margin: decision.margin,
      });

      const chosenCandidate = decision.candidate ?? null;
      const fillText = decision.text ?? null;

      if (decision.kind === "done") {
        if (options.verifyChecks) {
          const check = await options.verifyChecks(run.page);
          run.throwIfAborted();
          if (!check.ok) {
            if (verifyRejections >= 2)
              return run.finish(STUCK, `verification checks failed: ${check.failed.join("; ")}`);
            verifyRejections += 1;
            const msg = `Checks failed (${check.failed.join("; ")})`;
            run.tacticalHints.push(`Verification rejected premature completion: ${msg}`);
            run.pushNote("verify", "VERIFY_CHECKS", msg);
            continue;
          }
        }
        const av = handleVis(
          await runAuxVisualDoneCheck(run, state, visCtx, visualIntent.needsVisual, facts.unseenCanvases),
        );
        if (av.done) return av.done;
        if (av.retry) continue;
        const vGate = await verifyVisualGoalDone(run, state, facts.unseenCanvases);
        if (!vGate.ok) {
          run.tacticalHints.push(`Visual check rejected premature completion: ${vGate.reason}`);
          run.pushNote("verify", "VISUAL_GATE", vGate.reason ?? "not met");
          continue;
        }
        const visualAns = await answerVisualQuestion(run, state, run.page);
        return finalizeDone(run, state, decision.reason, visualAns ? { visual: visualAns } : {});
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
        const rec = await recoverStuck(decision.reason);
        if (rec !== "retry") return rec;
        continue;
      }

      if (!attemptedChoice) {
        if (!chosenCandidate) return run.finish(STUCK, decision.reason);
        const op = String(chosenCandidate.raw.kind ?? "ACT").toUpperCase();
        attemptedChoice = {
          operation: op,
          action: chosenCandidate.raw,
          text: fillText,
          confidence: Number((decision.score / 4).toFixed(3)),
        };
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
