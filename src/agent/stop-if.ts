/**
 * Deterministic global `stop_if` guard evaluator.
 * Rules in `stop_if` are combined with logical OR; predicates inside each rule's `when` are AND'd.
 * Never calls Jev or auxiliary LLMs.
 */

import * as check from "../check/index.ts";
import type { CheckItemRecord, Page } from "../core/types.ts";
import type { Attempt } from "./attempt.ts";
import { finalizeDone } from "./attempt.ts";
import { answerVisualQuestion } from "./auto-visual.ts";
import { type AuxVisualCtx, runAuxVisualStuck } from "./aux-visual.ts";
import { type AgentOptions, type AgentResult, CHECK_INCONCLUSIVE, STOP_CONDITION, STUCK } from "./outcomes.ts";
import type { AgentState } from "./state.ts";

/** Attempts Vision/Aux-Vision stuck recovery before returning STUCK. */
export async function recoverFromStuck(
  run: Attempt,
  state: AgentState,
  visCtx: AuxVisualCtx,
  reason: string,
): Promise<{ result?: AgentResult; beforePage?: Page; retry?: true }> {
  const v = await visCtx.vision.recover(run, state, visCtx);
  if (v?.result) return { result: v.result };
  if (v?.beforePage) return { beforePage: v.beforePage, retry: true };
  const av = await runAuxVisualStuck(run, state, visCtx);
  if (av.done) return { result: av.done, beforePage: av.beforePage };
  if (av.retry) return { beforePage: av.beforePage, retry: true };
  const visualAns = await answerVisualQuestion(run, state, run.page);
  if (visualAns) return { result: finalizeDone(run, state, "visual_goal_answer", { visual: visualAns }) };
  return { result: run.finish(STUCK, reason) };
}

export interface StopIfOutcome {
  done?: AgentResult;
  page: Page;
}

/** Evaluates global `plan.stop_if` rules against the current page without invoking any model. */
export async function evaluateGlobalStopIf(
  run: Attempt,
  options: AgentOptions,
  stage: "observe" | "post_action",
): Promise<StopIfOutcome> {
  const rules = run.plan.stop_if;
  if (!rules?.length) return { page: run.page };

  let page = run.page;
  for (const rule of rules) {
    if (!rule.when?.length) continue;
    let verdict: "PASS" | "FAIL" | "INCONCLUSIVE";
    let items: CheckItemRecord[];
    if (options.evalChecks) {
      const res = await options.evalChecks(page, rule.when, {
        sinceTs: run.plan.attempt_started_ts,
        shortCircuitOnFail: true,
        skipNonDeterministic: true,
      });
      run.throwIfAborted();
      page = res.page;
      run.page = page;
      verdict = res.verdict;
      items = res.items;
    } else {
      items = rule.when.map((raw) => {
        try {
          const parsed = check.parseExpectation(raw);
          const out = check.evaluate(page, parsed, {
            downloads: run.downloads,
            allowedDomains: options.allowedDomains ?? null,
            sinceTs: run.plan.attempt_started_ts,
          });
          return {
            check: raw,
            verdict: out.verdict,
            evidence: out.evidence || out.reason || "",
            ...(out.reason ? { reason: out.reason } : {}),
            deterministic: true,
          };
        } catch (error) {
          return {
            check: raw,
            verdict: "FAIL" as const,
            evidence: error instanceof Error ? error.message : String(error),
            deterministic: true,
          };
        }
      });
      verdict = items.some((i) => i.verdict === "FAIL")
        ? "FAIL"
        : items.some((i) => i.verdict === "INCONCLUSIVE")
          ? "INCONCLUSIVE"
          : "PASS";
    }

    if (verdict === "PASS") {
      const reason = rule.reason ?? `stop_if matched: ${rule.when.join(" && ")}`;
      run.stoppedBy = {
        source: "stop_if",
        ...(rule.id ? { rule_id: rule.id } : {}),
        reason,
        matched: items,
      };
      run.recorder.event("stop_if", {
        attempt: run.number,
        stage,
        rule_id: rule.id ?? null,
        reason,
        matched: items.map((i) => i.check),
      });
      run.pushNote("stop_if", "STOP_IF", reason, false);
      return { done: run.finish(STOP_CONDITION, reason), page };
    }

    if (verdict === "INCONCLUSIVE") {
      if (rule.on_inconclusive === "stop") {
        const reason = `stop_if inconclusive (${rule.id ?? rule.when.join(", ")}): ${items.map((i) => `${i.check}=${i.verdict}`).join("; ")}`;
        run.checkItems.push(...items);
        run.recorder.event("stop_if_inconclusive", {
          attempt: run.number,
          stage,
          rule_id: rule.id ?? null,
          action: "stop",
        });
        return { done: run.finish(CHECK_INCONCLUSIVE, reason), page };
      }
      run.recorder.event("stop_if_inconclusive", {
        attempt: run.number,
        stage,
        rule_id: rule.id ?? null,
        action: "continue",
      });
    }
  }
  return { page };
}
