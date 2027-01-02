/**
 * Hybrid DOM + Jev Vision fallback inside the agent loop.
 *
 * Triggered when DOM observation has unseen canvases/low confidence or is about to give up (`STUCK`),
 * keeping normal DOM steps zero-vision-cost while handling Canvas, icon-only controls, shadow UIs, and
 * unlabeled elements without sending screenshots to the host LLM.
 */

import type { Action, NormalizedBox, Page } from "../core/types.ts";
import { type Attempt, pauseForHumanGate } from "./attempt.ts";
import { execute } from "./execute.ts";
import { noteVisionActed } from "./execute-notes.ts";
import { DO_NOT_SUBMIT_RE } from "./goal-intent.ts";
import { crossesHumanBoundary, pendingHumanStep } from "./human-gate.ts";
import { type AgentOptions, type AgentResult, ESCALATE, NEEDS_HUMAN, READ_ONLY } from "./outcomes.ts";
import { GateRefused, type PressGate } from "./press-gate.ts";
import { type ReadOnly, refusal } from "./readonly.ts";
import type { AgentState } from "./state.ts";
import { findNumericMismatch, formatMismatchDetail, isFinalizingClick } from "./value-guard.ts";

const MIN_VISIBLE_CONFIDENCE = 0.6;
const MIN_BOX_CONFIDENCE = 0.5;
const MAX_FALLBACKS_PER_URL = 2;
const SUBMIT_TARGET_RE = /\b(submit|send)\b|送信/i;
const PASSWORD_TARGET_RE = /password|passwd|パスワード/i;

export class VisionFallback {
  private readonly usedPerUrl = new Map<string, number>();
  private readonly missedStates = new Set<string>();

  private stateKey(run: Attempt): string {
    const url = String(run.page.url ?? "");
    const textLen = typeof run.page.text === "string" ? run.page.text.length : 0;
    const actionCount = Array.isArray(run.page.actions) ? run.page.actions.length : 0;
    return `${url}|${textLen}|${actionCount}`;
  }

  canTry(run: Attempt): boolean {
    if (!run.policy.locateBox || !run.browser.screenshotJpeg) return false;
    if (this.missedStates.has(this.stateKey(run))) return false;
    const key = String(run.page.url ?? "");
    return (this.usedPerUrl.get(key) ?? 0) < MAX_FALLBACKS_PER_URL;
  }

  /**
   * Attempts to visually locate and act on the next target using Jev Vision `box`.
   * Returns:
   * - `{ handled: true, result?: AgentResult, beforePage, action }` if a visual action ran or was refused by read-only
   * - `{ handled: false }` if Vision could not confidently locate a target
   */
  async tryLocateAndAct(
    run: Attempt,
    options: {
      readOnly?: ReadOnly | null;
      memory?: AgentOptions["memory"];
      wanted?: string | null;
      fillText?: string | null;
      screenshots?: boolean;
      barred?: (label: string) => boolean;
      gate?: PressGate;
    },
  ): Promise<{ handled: boolean; result?: AgentResult; beforePage?: Page; action?: Action }> {
    if (!this.canTry(run)) return { handled: false };
    const key = String(run.page.url ?? "");
    this.usedPerUrl.set(key, (this.usedPerUrl.get(key) ?? 0) + 1);

    const plan = run.activePlan();
    const hints = [...(plan.notes ?? []), ...(plan.instructions ?? [])].filter(Boolean);
    const targetDesc = options.wanted
      ? `${options.wanted} for goal: ${plan.goal}`
      : `Next UI control needed for goal: ${plan.goal}`;

    const landmarks = options.memory?.landmarks?.(run.page.url) ?? [];
    const context: Record<string, unknown> = {
      goal: plan.goal,
      ...(hints.length ? { hints: hints.join(" | ") } : {}),
      ...(landmarks.length ? { known_visual_landmarks: landmarks } : {}),
    };

    const jpeg = await run.browser.screenshotJpeg?.(70);
    run.throwIfAborted();
    if (!jpeg || !run.policy.locateBox) return { handled: false };

    const located = await run.policy.locateBox(jpeg, targetDesc, context);
    run.throwIfAborted();
    run.flushCalls();
    run.recorder.event("vision_fallback", {
      attempt: run.number,
      visible: located.visible,
      confidence: located.confidence,
      found: Boolean(located.box),
    });

    if (located.visible < MIN_VISIBLE_CONFIDENCE || !located.box || located.confidence < MIN_BOX_CONFIDENCE) {
      this.missedStates.add(this.stateKey(run));
      return { handled: false };
    }

    const box: NormalizedBox = located.box;
    const w = typeof run.page.w === "number" && run.page.w > 0 ? run.page.w : 1280;
    const h = typeof run.page.h === "number" && run.page.h > 0 ? run.page.h : 720;
    const cx = Math.round(((box.left + box.right) / 2) * w);
    const cy = Math.round(((box.top + box.bottom) / 2) * h);

    // Inspect underlying DOM element at point (if any) to enforce read-only safety.
    const pointInfo = run.browser.inspectPoint ? await run.browser.inspectPoint(cx, cy).catch(() => null) : null;
    run.throwIfAborted();
    const label = pointInfo?.label || options.wanted || `visual(${cx},${cy})`;
    const change = pointInfo?.change ?? (pointInfo?.tag === "a" ? null : "visual");
    // A canvas or a frame we cannot see into is one element for many targets, and no name says nothing.
    const unidentified = !pointInfo?.label || /^(canvas|iframe|frame)$/.test(pointInfo.tag);
    if (options.barred?.(label)) {
      run.recorder.event("vision_barred", { attempt: run.number, target: label });
      this.missedStates.add(this.stateKey(run));
      return { handled: false };
    }

    const fillText = options.fillText ?? null;
    const isFill = fillText !== null && fillText !== "";
    if (!isFill && DO_NOT_SUBMIT_RE.test(plan.goal) && SUBMIT_TARGET_RE.test(label)) {
      run.recorder.event("vision_submit_refused", { attempt: run.number, target: label });
      this.missedStates.add(this.stateKey(run));
      return { handled: false };
    }
    if (
      isFill &&
      (pointInfo?.isPassword || PASSWORD_TARGET_RE.test(label) || PASSWORD_TARGET_RE.test(options.wanted ?? ""))
    ) {
      run.recorder.event("vision_password_refused", { attempt: run.number, target: label });
      this.missedStates.add(this.stateKey(run));
      return { handled: true, result: run.finish(NEEDS_HUMAN, "Refused to type into password field via vision") };
    }
    const action: Action = {
      kind: isFill ? "fill_box" : "click_box",
      label,
      box,
      x: cx,
      y: cy,
      ...(change ? { change } : {}),
    };

    if (options.readOnly) {
      const why = refusal(action, options.readOnly);
      if (why) {
        run.recorder.event("read_only_refused", { attempt: run.number, kind: action.kind, target: label });
        return { handled: true, result: run.finish(READ_ONLY, `read-only: ${why}`) };
      }
    }

    const pendingHuman = pendingHumanStep(plan);
    if (pendingHuman && crossesHumanBoundary(plan, pendingHuman, action)) {
      return { handled: true, result: pauseForHumanGate(run, pendingHuman, "playbook_human_vision_boundary") };
    }
    if (!isFill) {
      const mismatch = findNumericMismatch(run.page, plan.values ?? []);
      if (mismatch && (isFinalizingClick(action) || action.change === "form")) {
        run.recorder.event("value_guard", {
          attempt: run.number,
          label: mismatch.label,
          target: label,
          source: "vision",
          refused: true,
        });
        this.missedStates.add(this.stateKey(run));
        return {
          handled: true,
          result: run.finish(ESCALATE, formatMismatchDetail(label, mismatch), {
            field: { label: mismatch.label, shown: mismatch.shown, wanted: mismatch.wanted, source: mismatch.source },
          }),
        };
      }
    }

    const beforePage = run.page;
    try {
      run.page = await execute(
        run.browser,
        beforePage,
        {
          operation: isFill ? "FILL" : "CLICK",
          action,
          text: isFill ? fillText : null,
          confidence: located.confidence,
          gate: {
            vision: true,
            score: located.confidence * 4,
            ...(unidentified
              ? {
                  visionTarget: {
                    askedFor: targetDesc,
                    element: pointInfo?.tag || "unknown",
                    ...(hints.length ? { hints: hints.join(" | ") } : {}),
                  },
                }
              : {}),
            boxTarget: pointInfo ? pointInfo.tag || pointInfo.role : null,
          },
        },
        run.history,
        run.recorder,
        {
          decidedBy: `${run.policy.name}:vision`,
          attempt: run.number,
          onChange: run.onChange,
          values: [...plan.values, ...(plan.files ?? [])],
          memory: options.memory,
          screenshots: options.screenshots,
          downloads: run.downloads,
          gate: options.gate,
          run,
        },
      );
    } catch (error) {
      if (error instanceof GateRefused) {
        this.missedStates.add(this.stateKey(run));
        return { handled: true, result: run.finish(error.outcome, error.detail) };
      }
      throw error;
    }
    run.throwIfAborted();

    const ran = run.history[run.history.length - 1];
    if (ran?.page_changed && options.memory?.recordLandmark) {
      options.memory.recordLandmark(run.page.url, label, box);
    }
    return { handled: true, beforePage, action };
  }

  /** Runs vision recovery and updates state diff; returns result, beforePage if handled, or null if not handled. */
  async recover(
    run: Attempt,
    state: AgentState,
    options: { readOnly?: ReadOnly | null; memory?: AgentOptions["memory"]; screenshots?: boolean },
  ): Promise<{ result?: AgentResult; beforePage?: Page } | null> {
    if (!this.canTry(run)) return null;
    const visual = await this.tryLocateAndAct(run, {
      ...options,
      gate: state.gate,
      barred: (label) => state.barred(label, String(run.page.url ?? "")),
    });
    run.throwIfAborted();
    if (visual.result) return { result: visual.result };
    if (visual.handled && visual.beforePage && visual.action) {
      noteVisionActed(run, state, visual.action, visual.beforePage);
      return { beforePage: visual.beforePage };
    }
    return null;
  }
}
