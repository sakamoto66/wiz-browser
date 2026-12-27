/** Integrated 4-layer agent loop: Layer 1 (facts/diff/candidates) -> Layer 2 (Jev) -> Layer 3 (fast-path/scans/arbiter) -> Layer 4 (helper). */

import type { Recorder } from "../core/metrics.ts";
import { type Action, type Page, type Plan, type Policy, StalePage, type StepFacts } from "../core/types.ts";
import { decideWithArbiter } from "./arbiter.ts";
import {
  Attempt,
  finalizeDone,
  maybeStallAndReplan,
  resolveOrMissingValue,
  routeZonesIfLarge,
  throwIfAborted,
} from "./attempt.ts";
import { DeadEnd } from "./dead-end.ts";
import { Decline } from "./decline.ts";
import { type ExecuteChoice, noteDropped, noteRefused, runDeterministicScans, runStepExecution } from "./execute.ts";
import { buildAllUsableCandidates, selectBalancedCandidates } from "./facts/candidates.ts";
import { actionSig, computeLastActionDiff } from "./facts/diff.ts";
import { extractDomFacts } from "./facts/dom-facts.ts";
import { evaluateFastPath } from "./fast-path.ts";
import { findOnLongPage } from "./find.ts";
import { asksSeparateJobs, DO_NOT_SUBMIT_RE, messagesToLookUp, notePressCounts } from "./goal-intent.ts";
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
import { AgentState } from "./state.ts";
import { VisionFallback } from "./vision-fallback.ts";

const MAX_WALL_MS = 180_000;
const OPERABLE = new Set(["click", "hover", "fill", "select", "upload"]);
const DESTRUCTIVE_RE = /\b(delete|erase|purge|remove|destroy|cancel|unsubscribe|sign\s*in|log\s*in)\b/i;

/** Runs one 4-layer agent attempt until a terminal AgentResult is produced. */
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
  });
  const [state, runDecline, runDeadEnd] = [new AgentState(), new Decline(run), new DeadEnd(run)];
  const [vision, helper, ro] = [new VisionFallback(), options.helper ?? null, options.readOnly ?? null];
  const [allValues, startUrl] = [[...(plan.values ?? []), ...(plan.files ?? [])], String(initialPage.url ?? "")];
  const refuse = ro ? (a: Action) => refusal(a, ro) : null;
  let [prevPage, verifyRejections, diagnosedThisStall, step] = [null as Page | null, 0, false, 0];

  const reobserve = async () => {
    prevPage = run.page;
    run.page = await browser.observe();
    run.throwIfAborted();
    run.onChange(run.page);
  };
  const execStep = (c: ExecuteChoice, sig: string, by: string) =>
    runStepExecution(run, state, c, sig, step, by, allValues, options);
  const tryVision = async (clearDiag = false): Promise<{ done?: AgentResult; ok?: boolean }> => {
    const v = await vision.recover(run, state, {
      readOnly: ro,
      memory: options.memory,
      screenshots: options.screenshots,
    });
    if (v?.result) return { done: v.result };
    if (v?.beforePage) {
      if (clearDiag) diagnosedThisStall = false;
      prevPage = v.beforePage;
      return { ok: true };
    }
    return {};
  };
  const recoverStuck = async (
    acts: Action[],
    facts: StepFacts | undefined,
    visits: number,
    reason: string,
  ): Promise<AgentResult | "retry"> => {
    if (helper && helper.jobs?.continue !== "host") {
      const l4 = await maybeStallAndReplan(run, state, helper, step, acts, facts, visits, diagnosedThisStall, true);
      diagnosedThisStall = l4.diagnosed;
      if (l4.done) return l4.done;
      if (l4.recovered) return "retry";
    }
    const v = await tryVision();
    return v.done ? v.done : v.ok ? "retry" : run.finish(STUCK, reason);
  };

  while (true) {
    run.throwIfAborted();
    if (performance.now() - started >= MAX_WALL_MS) return run.finish(ATTEMPT_BUDGET, "wall-clock budget exceeded");
    step += 1;

    const stop = stopReason(run.history, run.page, run.number, budget, run.decisions);
    if (stop) {
      if (stop[0] !== STUCK) return run.finish(stop[0], stop[1]);
      const rec = await recoverStuck((run.page.actions ?? []) as Action[], undefined, 0, stop[1]);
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
      const [pageUrl, pageTitle, pageText] = [
        String(run.page.url ?? ""),
        String(run.page.title ?? ""),
        String(run.page.text ?? ""),
      ];
      const urlVisits = state.recordUrlVisit(pageUrl);
      state.cycles.observe(run.page);
      state.addEvidence({ url: pageUrl, title: pageTitle, text: pageText.slice(0, 8500) });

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

      const noOps = executed(run.history).length === 0 && !allActions.some((a) => OPERABLE.has(String(a.kind ?? "")));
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
        if (fp.outcome === GOAL_REPORTED) return await finalizeDone(run, state, helper, step, fp.detail ?? null);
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

      const scanOut = await runDeterministicScans(run, state, helper, step, refuse);
      if (scanOut && "done" in scanOut) return scanOut.done;
      if (scanOut?.reobserve || (await findOnLongPage(run, state.searched))) {
        await reobserve();
        continue;
      }

      if (helper && helper.jobs?.continue !== "host") {
        const l4 = await maybeStallAndReplan(
          run,
          state,
          helper,
          step,
          allActions,
          facts,
          urlVisits,
          diagnosedThisStall,
        );
        diagnosedThisStall = l4.diagnosed;
        if (l4.done) return l4.done;
      }

      run.bumpDecisions();
      if (usable.length > 34 && policy.scoreZones) candidates = await routeZonesIfLarge(run, usable, state, step);
      const doNotSubmit = DO_NOT_SUBMIT_RE.test(plan.goal);
      const reqA = {
        goal: plan.goal,
        page: run.page,
        facts,
        candidates,
        history: run.history,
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
      let fillText = decision.text ?? null;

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
        return await finalizeDone(run, state, helper, step, decision.reason);
      }
      if (decision.kind === "vision_fallback") {
        const v = await tryVision(true);
        if (v.done) return v.done;
        if (v.ok) continue;
        return run.finish(STUCK, decision.reason);
      }
      if (decision.kind === "decline") {
        const declined = await runDecline.choose();
        run.throwIfAborted();
        if (!declined)
          return run.finish(facts.activeDialog || perception.hasBlocker >= 0.6 ? BLOCKED : STUCK, decision.reason);
        attemptedChoice = declined;
      } else if (decision.kind === "needs_value" && chosenCandidate?.raw) {
        if (helper && messagesToLookUp(run.plan.goal, allActions))
          return await finalizeDone(run, state, helper, step, "a question needs no message sent", true);
        const resolved = await resolveOrMissingValue(
          run,
          state,
          helper,
          step,
          chosenCandidate.raw,
          allActions,
          pageText,
          facts,
        );
        if ("result" in resolved) return resolved.result;
        fillText = resolved.text;
      } else if (decision.kind === "stuck") {
        const rec = await recoverStuck(allActions, facts, urlVisits, decision.reason);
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
      if (res.progressed) diagnosedThisStall = false;
      prevPage = res.before;
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (error instanceof StalePage) {
        const observed = run.page;
        run.page = await browser.observe();
        run.throwIfAborted();
        if (attemptedChoice) noteRefused(recorder, run.history, attemptedChoice, error, observed, run.page, run.number);
        else noteDropped(recorder, run.number, null, error.message);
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
