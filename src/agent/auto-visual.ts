/**
 * Visual intent detection, visual done-gate, and Yes/No visual Q&A inside `browser_do` (Jev Vision).
 * Skips review star-rating goals when DOM review decoding already handles stars without screenshots.
 */

import type { Page, Policy, VisualQueryResult } from "../core/types.ts";
import type { Attempt } from "./attempt.ts";
import { readsReviews } from "./goal-intent.ts";
import type { AgentState } from "./state.ts";

const VISUAL_ASKED = 0.7;
const VISUAL_CUE_RE =
  /\b(colou?r|red|blue|green|yellow|orange|purple|pink|black|white|gr[ae]y|icon|image|photo|picture|logo|chart|graph|map|seat|canvas|badge|stars?|visual|screenshot|highlight|highlighted|checked|dark mode|light mode|thumbnail|diagram|dial|slider)\b|色|赤|青|緑|黄|画像|写真|アイコン|グラフ|地図|座席|見た目|星/i;
const STRICT_MEDIA_CUE_RE =
  /\b(image|photo|picture|logo|chart|graph|map|seat|canvas|screenshot|diagram|colou?r)\b|画像|写真|グラフ|地図|座席/i;

interface VisualIntent {
  needsVisual: boolean;
  visualQuestion: boolean;
}

const VISUAL_INTENT_QUESTIONS = [
  {
    key: "needs_visual",
    instructions:
      "Does `goal` depend on visual appearance that plain DOM text may omit (such as colors, icons, images, star-rating graphics, canvas/map/seat-chart, layout position, or visual highlight state)?",
  },
  {
    key: "visual_question",
    instructions:
      "Is `goal` asking a visual Yes/No question about how something looks on the page (rather than asking to navigate, fill, click, or extract text)?",
  },
];

/** Evaluates once per attempt whether the goal relies on visual perception or asks a visual Yes/No question. */
export async function detectVisualIntent(
  policy: Policy,
  goal: string,
  state: AgentState,
  unseenCanvases = 0,
): Promise<VisualIntent> {
  if (state.visualIntent) return state.visualIntent;
  const reviewStarOnly = unseenCanvases === 0 && readsReviews(goal) && !STRICT_MEDIA_CUE_RE.test(goal);
  if (!policy.scoreNoul || reviewStarOnly || (unseenCanvases === 0 && !VISUAL_CUE_RE.test(goal))) {
    state.visualIntent = { needsVisual: unseenCanvases > 0, visualQuestion: false };
    return state.visualIntent;
  }
  const got = await policy.scoreNoul({ goal }, VISUAL_INTENT_QUESTIONS, "goal_visual");
  state.visualIntent = {
    needsVisual: unseenCanvases > 0 || (got.get("needs_visual") ?? 0) >= VISUAL_ASKED,
    visualQuestion: (got.get("visual_question") ?? 0) >= VISUAL_ASKED,
  };
  return state.visualIntent;
}

/** Verifies a visual goal against the live viewport screenshot before accepting `GOAL_REPORTED`. */
export async function verifyVisualGoalDone(
  run: Attempt,
  state: AgentState,
  unseenCanvases: number,
): Promise<{ ok: boolean; reason?: string }> {
  const needs = unseenCanvases > 0 || (Boolean(state.visualIntent?.needsVisual) && !state.reviewsScanned);
  if (!needs || state.visualDoneRejects >= 1) return { ok: true };
  if (!run.browser.screenshotJpeg || !run.policy.verifyVisualClaims) return { ok: true };
  const jpeg = await run.browser.screenshotJpeg(70);
  run.throwIfAborted();
  const verdicts = await run.policy.verifyVisualClaims(jpeg, [run.plan.goal]);
  run.throwIfAborted();
  run.flushCalls();
  const v = verdicts.get(run.plan.goal);
  run.recorder.event("visual_done_gate", {
    attempt: run.number,
    verdict: v?.verdict ?? "UNKNOWN",
    confidence: v?.confidence ?? null,
  });
  if (v?.verdict === "NOT_MET") {
    state.visualDoneRejects += 1;
    return { ok: false, reason: `visual check did not confirm goal (confidence=${v.confidence.toFixed(2)})` };
  }
  return { ok: true };
}

/** Answers a visual Yes/No question via Jev Vision `askVisual` and returns a structured verdict for `DoResult.visual`. */
export async function answerVisualQuestion(
  run: Attempt,
  state: AgentState,
  _page: Page,
): Promise<{ answer: boolean | string; confidence: number; noul?: number } | undefined> {
  if (!state.visualIntent?.visualQuestion) return undefined;
  if (!run.browser.screenshotJpeg || !run.policy.askVisual) return undefined;
  const jpeg = await run.browser.screenshotJpeg(70);
  run.throwIfAborted();
  const ans: VisualQueryResult = await run.policy.askVisual(jpeg, run.plan.goal);
  run.throwIfAborted();
  run.flushCalls();
  const answer = ans.choice !== undefined ? ans.choice : (ans.noul ?? 0) >= 0.5;
  run.recorder.event("visual_goal_answer", {
    attempt: run.number,
    answer,
    confidence: ans.confidence,
    ...(ans.noul !== undefined ? { noul: ans.noul } : {}),
  });
  return { answer, confidence: ans.confidence, ...(ans.noul !== undefined ? { noul: ans.noul } : {}) };
}
