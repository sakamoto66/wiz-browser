/**
 * `browser_act`: single-shot DOM or Jev Vision (`visual_target`) action override.
 * Preserves freshness checking, read-only refusal, MutationUncertain safety, and optional `resume` back to Jev.
 */

import { actionsIn, samePage } from "../agent/guards.ts";
import * as agent from "../agent/index.ts";
import * as readonly from "../agent/readonly.ts";
import {
  finalizesVisualQuestion,
  type GuardRefusal,
  hostActRefusal,
  mismatch,
  verifyMismatchByVision,
} from "../agent/value-guard.ts";
import type { Driver } from "../browser/driver.ts";
import { Browser } from "../browser/index.ts";
import { CliExit, OK, STALE, UNCERTAIN } from "../commands/context.ts";
import { quote } from "../core/format.ts";
import { pageEvent, Recorder, safeUrl } from "../core/metrics.ts";
import {
  type Action,
  Decision,
  type HistoryEntry,
  MutationUncertain,
  type Page,
  type Policy,
  StalePage,
} from "../core/types.ts";
import { actionSpace, modelState, resolve as resolveDomAction } from "../policies/base.ts";
import { finalizesQuestion } from "../policies/prompts.ts";
import { memoryEnabled, memoryUseEnabled, SiteMemory } from "../storage/memory.ts";
import * as session from "../storage/session.ts";
import { executeDo } from "./do.ts";
import {
  allPagesClosedFor,
  attachDriver,
  canWriteRecorder,
  compactElements,
  compactPageText,
  createPolicy,
  isSessionClosing,
  loggable,
  requireActiveSession,
  runSessionOp,
  saveActiveSession,
  throwIfOpAborted,
  validateUploadPath,
} from "./runtime.ts";
import type { ActInput, ActResult } from "./types.ts";

const ACTION_TO_OP: Record<string, string> = {
  click: "CLICK",
  fill: "TYPE_TEXT",
  select: "SELECT",
  upload: "UPLOAD_FILE",
};

interface ResolvedAct {
  decision: Decision;
  summary: string;
}

function assertReadOnlyAllowed(state: session.State, action: Action | null | undefined): void {
  const ro = readonly.inForce(state);
  if (!ro || !action) return;
  const refused = readonly.refusal(action, ro);
  if (refused) throw new CliExit(`read-only: ${refused}`);
}

async function buildVisualDecision(
  state: session.State,
  driver: Driver,
  input: ActInput,
  recorder: Recorder,
  memory: SiteMemory | undefined,
  signal?: AbortSignal,
): Promise<ResolvedAct> {
  if (!driver.screenshotJpeg) throw new CliExit("Engine does not support JPEG screenshots for visual_target.");
  const target = input.visual_target as string;
  const policy = createPolicy(signal);
  try {
    if (!policy.locateBox) throw new CliExit("Active policy does not support visual box grounding.");
    const jpeg = await driver.screenshotJpeg(70);
    throwIfOpAborted(signal);
    const located = await policy.locateBox(jpeg, target);
    throwIfOpAborted(signal);
    recorder.flushCalls(policy);
    if (!located.box || located.visible < 0.5) {
      throw new CliExit(`Visual target not found on screen: "${target}" (visible=${located.visible.toFixed(2)})`);
    }
    const w = typeof state.page.w === "number" && state.page.w > 0 ? state.page.w : 1280;
    const h = typeof state.page.h === "number" && state.page.h > 0 ? state.page.h : 720;
    const cx = Math.round(((located.box.left + located.box.right) / 2) * w);
    const cy = Math.round(((located.box.top + located.box.bottom) / 2) * h);
    const pointInfo = driver.inspectPoint ? await driver.inspectPoint(cx, cy).catch(() => null) : null;
    throwIfOpAborted(signal);
    const change = pointInfo?.change ?? (pointInfo?.tag === "a" ? null : "visual");
    const kind = input.action === "fill" ? "fill_box" : "click_box";
    const actionObj: Action = { kind, label: target, box: located.box, x: cx, y: cy, ...(change ? { change } : {}) };
    assertReadOnlyAllowed(state, actionObj);
    const decision = new Decision(input.action === "fill" ? "TYPE_TEXT" : "CLICK", actionObj, {
      confidence: located.confidence,
      text: input.action === "fill" ? (input.text ?? "") : null,
    });
    if (memory) memory.recordLandmark(state.page.url, target, located.box);
    return { decision, summary: `${kind.toUpperCase()} "${target}" @(${cx},${cy})` };
  } finally {
    await policy.close?.();
  }
}

function buildScrollDecision(page: Page, input: ActInput): ResolvedAct {
  const dir = input.direction === "up" ? "UP" : "DOWN";
  const defaultOp = `SCROLL_${dir}`;
  const [, , controls] = actionSpace(page.actions ?? []);
  let op = defaultOp;
  if (input.target) {
    const raw = String(input.target).trim().toUpperCase();
    const areaNum = raw.replace(/^SCROLL_AREA_/, "").replace(/_(UP|DOWN)$/, "");
    const areaOp = `SCROLL_AREA_${areaNum}_${dir}`;
    op = controls.has(raw) ? raw : controls.has(areaOp) ? areaOp : raw;
  } else if (!controls.has(defaultOp)) {
    const areaOps = [...controls.keys()].filter((k) => /^SCROLL_AREA_\d+_/.test(k) && k.endsWith(`_${dir}`));
    if (areaOps.length === 1) op = areaOps[0];
    else if (areaOps.length > 1) {
      throw new CliExit(`Page cannot scroll directly; pass target area (${areaOps.join(", ")}).`);
    }
  }
  return { decision: resolveDomAction(page, op, null), summary: op };
}

function buildDomDecision(state: session.State, input: ActInput): ResolvedAct {
  const op = ACTION_TO_OP[input.action];
  if (!op) throw new CliExit(`Unsupported action: ${input.action}`);
  if (!input.target) throw new CliExit(`\`target\` (or \`visual_target\`) is required for action="${input.action}".`);
  const [, targets] = actionSpace(state.page.actions ?? []);
  if (!targets.get(op)?.has(input.target)) {
    throw new CliExit(
      `Target ${input.target} is not valid for ${op}. Run browser_read(mode="elements") to see current indices.`,
    );
  }
  const decision = resolveDomAction(state.page, op, input.target);
  if (input.action === "fill") decision.text = input.text ?? "";
  if (input.action === "upload") {
    if (!input.file) throw new CliExit('`file` path is required for action="upload".');
    decision.text = validateUploadPath(input.file);
  }
  assertReadOnlyAllowed(state, decision.action);
  return { decision, summary: `${op} ${input.target}` };
}

async function resolveDecision(
  state: session.State,
  driver: Driver,
  input: ActInput,
  recorder: Recorder,
  memory: SiteMemory | undefined,
  signal?: AbortSignal,
): Promise<ResolvedAct> {
  if (input.visual_target && (input.action === "click" || input.action === "fill")) {
    return await buildVisualDecision(state, driver, input, recorder, memory, signal);
  }
  if (input.action === "scroll") return buildScrollDecision(state.page, input);
  if (input.action === "wait") return { decision: resolveDomAction(state.page, "WAIT", null), summary: "WAIT" };
  if (input.action === "press") {
    const key = input.key?.trim() || "Enter";
    return { decision: new Decision("PRESS", { kind: "press", key, label: key }), summary: `PRESS ${key}` };
  }
  if (input.action === "tab") {
    const tabNum = input.tab ?? (input.target ? Number(input.target) : NaN);
    if (!Number.isInteger(tabNum) || tabNum < 1) {
      throw new CliExit('`tab` (1-based index) is required for action="tab".');
    }
    return { decision: resolveDomAction(state.page, `TAB_${tabNum}`, null), summary: `TAB_${tabNum}` };
  }
  return buildDomDecision(state, input);
}

async function resolveHostActGuard(
  state: session.State,
  driver: Driver,
  decision: Decision,
  recorder: Recorder,
  signal?: AbortSignal,
): Promise<GuardRefusal | null> {
  const plan = state.plan ?? { values: [] };
  const guard = hostActRefusal(state.page, decision, plan);
  if (guard?.kind !== "value") return guard;
  const found = mismatch(state.page, plan.values ?? []);
  if (!found) return guard;
  // Send a viewport JPEG only for page-text mismatches or visual `click_box` presses.
  // DOM clicks against authoritative `field` mismatches use text-only `scoreNoul`.
  const useVision = found.source === "text" || decision.action?.kind === "click_box";
  if (useVision && !driver.screenshotJpeg) return guard;
  const attempt = state.plan?.attempt ?? 1;
  let policy: Policy | null = null;
  try {
    policy = createPolicy(signal);
  } catch {
    throwIfOpAborted(signal);
    return guard;
  }
  const hasNeededMethod = useVision
    ? Boolean(policy.verifyVisualClaims || policy.askVisual)
    : Boolean(policy.scoreNoul);
  if (!hasNeededMethod) {
    await policy.close?.();
    return guard;
  }
  const label = String(decision.action?.label ?? "");
  try {
    if (!useVision) {
      if (!policy.scoreNoul) return guard;
      const scores = await policy.scoreNoul(
        modelState(state.page, state.history, plan),
        [{ key: "finalizes", instructions: finalizesQuestion(quote(label)).instructions }],
        "finalizes",
      );
      throwIfOpAborted(signal);
      recorder.flushCalls(policy);
      const score = scores.get("finalizes");
      if (typeof score === "number" && score < 0.5) {
        recorder.event("value_guard", {
          attempt,
          kind: "value",
          label: found.label,
          target: label,
          score,
          refused: false,
          by: "host",
          vision: false,
        });
        return null;
      }
      return guard;
    }
    const jpeg = await driver.screenshotJpeg?.(70);
    throwIfOpAborted(signal);
    if (!jpeg) return guard;
    if (found.source === "text" && policy.verifyVisualClaims) {
      const verdict = await verifyMismatchByVision({
        found,
        jpeg,
        policy,
        signal,
        onCalls: () => recorder.flushCalls(policy as Policy),
        recorder,
        attempt,
        by: "host",
      });
      if (verdict === "MET") {
        recorder.event("value_guard", {
          attempt,
          kind: "value",
          label: found.label,
          target: label,
          refused: false,
          by: "host",
          vision: "MET",
        });
        return null;
      }
    }
    if (policy.askVisual) {
      const ans = await policy.askVisual(jpeg, finalizesVisualQuestion(label));
      throwIfOpAborted(signal);
      recorder.flushCalls(policy);
      if (typeof ans.noul === "number" && ans.noul < 0.5) {
        recorder.event("value_guard", {
          attempt,
          kind: "value",
          label: found.label,
          target: label,
          score: ans.noul,
          refused: false,
          by: "host",
          vision: "not_finalizes",
        });
        return null;
      }
    }
    return guard;
  } catch (error) {
    throwIfOpAborted(signal);
    recorder.event("value_guard_vision", {
      attempt,
      label: found.label,
      wanted: found.wanted,
      verdict: "unavailable",
      by: "host",
      reason: error instanceof Error ? error.message : String(error),
    });
    return guard;
  } finally {
    await policy?.close?.();
  }
}

export async function executeAct(input: ActInput): Promise<ActResult> {
  const state = requireActiveSession(input.session);
  const sid = session.id();
  return await runSessionOp<ActResult>(sid, async ({ signal }) => {
    const { driver, release } = await attachDriver(state, null, state.view, sid);
    const recorder = new Recorder(state.log, canWriteRecorder(signal, sid));
    const memory = memoryEnabled() ? new SiteMemory(undefined, memoryUseEnabled()) : undefined;

    let summary: string = input.action;
    try {
      throwIfOpAborted(signal);
      if (input.action === "navigate") {
        if (!input.url?.trim()) throw new CliExit('`url` is required for action="navigate".');
        if (!driver.goto) throw new CliExit("Current driver does not support navigation.");
        const target = input.url.trim();
        const prevPage = state.page;
        const attempt = state.plan.attempt ?? 1;
        await driver.goto(target);
        throwIfOpAborted(signal);
        const safeTarget = safeUrl(target);
        const prevUrl = prevPage?.url ?? target;
        const step: HistoryEntry = {
          step: state.history.length + 1,
          attempt,
          decided_by: "host",
          confidence: null,
          operation: "NAVIGATE",
          kind: "navigate",
          action: safeTarget ?? target,
          text: null,
          url: prevUrl,
          page_changed: null,
        };
        state.history.push(step);
        recorder.event("step", {
          step: step.step,
          attempt,
          decided_by: "host",
          confidence: null,
          operation: "NAVIGATE",
          kind: "navigate",
          action: safeTarget,
          url: safeUrl(prevUrl),
          region: null,
          value: null,
          page_changed: null,
        });
        state.page = await driver.observe();
        throwIfOpAborted(signal);
        step.page_changed = prevPage ? !samePage(state.page, prevPage) : true;
        recorder.event("step_result", { step: step.step, page_changed: step.page_changed });
        if (step.page_changed) recorder.event("page", pageEvent(state.page, attempt));
        await agent.captureScreenshot(
          driver,
          recorder,
          step.step,
          attempt,
          "action",
          state.page.url,
          actionsIn(state.history, attempt).length,
          typeof state.screenshots === "boolean" ? state.screenshots : process.env.WIZ_BROWSER_SCREENSHOTS === "1",
        );
        throwIfOpAborted(signal);
        state.ran = true;
        summary = `NAVIGATE ${target}`;
      } else {
        if (!state.page) {
          state.page = await driver.observe();
          throwIfOpAborted(signal);
        }
        const resolved = await resolveDecision(state, driver, input, recorder, memory, signal);
        summary = resolved.summary;
        let decision = resolved.decision;
        if (decision.action?.offscreen) {
          const { intoView } = await import("../agent/execute.ts");
          const moved = await intoView(driver, state.page, decision, recorder, state.plan.attempt ?? 1);
          throwIfOpAborted(signal);
          state.page = moved.page;
          decision = moved.decision;
        }
        const guard = await resolveHostActGuard(state, driver, decision, recorder, signal);
        if (guard) {
          const attempt = state.plan?.attempt ?? 1;
          recorder.event("value_guard", {
            attempt,
            kind: guard.kind,
            target: String(decision.action?.label ?? ""),
            refused: true,
            by: "host",
          });
          state.history.push({
            step: state.history.length + 1,
            attempt,
            kind: "verify",
            operation: "VALUE_GUARD",
            action: guard.detail,
            text: null,
            url: state.page.url,
            page_changed: true,
          });
          saveActiveSession(sid, state);
          return {
            session: sid,
            ok: false,
            refused: guard.detail,
            action_summary: summary,
            url: String(state.page?.url ?? ""),
            title: String(state.page?.title ?? ""),
            text: compactPageText(state.page),
            elements: compactElements(state.page).items,
            exit_code: OK,
          };
        }
        state.page = await agent.execute(driver, state.page, decision, state.history, recorder, {
          decidedBy: "host",
          attempt: state.plan.attempt ?? 1,
          values: loggable(state.plan),
          memory,
          screenshots:
            typeof state.screenshots === "boolean" ? state.screenshots : process.env.WIZ_BROWSER_SCREENSHOTS === "1",
        });
        throwIfOpAborted(signal);
        state.ran = true;
      }
      saveActiveSession(sid, state);
    } catch (error) {
      if (signal.aborted) {
        saveActiveSession(sid, state);
        throw error;
      }
      if (error instanceof StalePage) {
        if (driver instanceof Browser) await driver.flushPendingPageCloses();
        const isAllClosed = (err: unknown) =>
          err instanceof StalePage &&
          (err.message === "Every tab is closed" ||
            (Boolean(allPagesClosedFor(sid)) && !(driver instanceof Browser && driver.hasOpenTabs())));
        if (isAllClosed(error)) {
          saveActiveSession(sid, state);
          throw error;
        }
        try {
          state.page = await driver.observe();
        } catch (observeError) {
          if (
            isAllClosed(observeError) ||
            !(observeError instanceof StalePage) ||
            (driver instanceof Browser && driver.disconnectedUnexpectedly())
          ) {
            saveActiveSession(sid, state);
            throw observeError;
          }
        }
        if (isAllClosed(error)) {
          saveActiveSession(sid, state);
          throw error;
        }
        saveActiveSession(sid, state);
        return {
          session: sid,
          ok: false,
          stale: true,
          action_summary: summary,
          url: String(state.page?.url ?? ""),
          title: String(state.page?.title ?? ""),
          text: compactPageText(state.page),
          elements: compactElements(state.page).items,
          exit_code: STALE,
        };
      }
      if (error instanceof MutationUncertain) {
        saveActiveSession(sid, state);
        return {
          session: sid,
          ok: false,
          uncertain: true,
          action_summary: summary,
          url: String(state.page?.url ?? ""),
          title: String(state.page?.title ?? ""),
          text: error.message,
          exit_code: UNCERTAIN,
        };
      }
      saveActiveSession(sid, state);
      throw error;
    } finally {
      recorder.close();
      await release();
    }

    const baseResult: ActResult = {
      session: sid,
      ok: true,
      action_summary: summary,
      url: String(state.page?.url ?? ""),
      title: String(state.page?.title ?? ""),
      text: compactPageText(state.page),
      exit_code: OK,
    };
    if (input.resume && !signal.aborted && !isSessionClosing(sid) && session.load(sid)) {
      baseResult.resumed = await executeDo({ session: sid }, undefined, signal);
      baseResult.exit_code = baseResult.resumed.exit_code ?? OK;
    }
    return baseResult;
  });
}
