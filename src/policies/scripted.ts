/** Fixed steps from the task file. No API. It tests the harness, not an agent. */

import { quote } from "../core/format.ts";
import {
  type Action,
  type ActionCandidate,
  type ModelCall,
  type PerceptionRequest,
  type PerceptionResult,
  type Policy,
  PolicyError,
} from "../core/types.ts";
import { actionSpace, OPERATIONS, resolve } from "./base.ts";

export interface ScriptStep {
  operation: string;
  label?: string;
  /** When set, only a candidate in this row matches: its observed context or row heading must equal it. */
  row?: string;
  text?: string;
}

function sameAction(a: Record<string, unknown>, b: Record<string, unknown> | null): boolean {
  if (!b) return false;
  if (a === b) return true;
  if (a.id !== undefined && b.id !== undefined && a.id === b.id && a.kind === b.kind) return true;
  return a.kind === b.kind && a.label === b.label && a.node === b.node;
}

function findScrollDownCandidate(candidates: ActionCandidate[]): ActionCandidate | undefined {
  return candidates.find(
    (c) =>
      String(c.raw.id ?? "").toUpperCase() === "SCROLL_DOWN" ||
      (c.raw.kind === "scroll" && Number(c.raw.delta ?? 1) > 0),
  );
}

/**
 * A step advances only once its action reaches the history.
 *
 * A stale page means nothing happened, so the same step is chosen again on the fresh page.
 * A step without a label is a control such as SCROLL_UP or WAIT.
 */
export class ScriptedPolicy implements Policy {
  name = "scripted";
  calls: ModelCall[] = [];
  private position = 0;
  private pending: number | null = null; // history length when the current step was chosen
  private readonly script: ScriptStep[];

  /** Stands in for Jev's reading of the goal: yes to the listed question keys, no to the rest. */
  scoreNoul?: Policy["scoreNoul"];

  constructor(script: ScriptStep[], yes: readonly string[] = []) {
    this.script = script;
    if (yes.length) this.scoreNoul = async (_state, items) => new Map(items.map((i) => [i.key, +yes.includes(i.key)]));
  }

  config(): Record<string, unknown> {
    return { chooser: "scripted" };
  }

  async perceive(request: PerceptionRequest): Promise<PerceptionResult> {
    if (this.pending !== null && request.history.length > this.pending) this.position += 1;
    this.pending = null;

    const currentTab = (request.page.tabs as { current?: number } | undefined)?.current;
    while (this.position < this.script.length) {
      const tabMatch = /^TAB_(\d+)$/.exec(this.script[this.position].operation);
      if (!tabMatch || currentTab !== Number(tabMatch[1])) break;
      this.position += 1;
    }

    const scores = new Map<string, number>(request.candidates.map((c) => [c.key, 0]));
    const destructive = new Map<string, number>();
    const result = (
      goalDone: number,
      hasBlocker = 0,
      fillValue: string | null = null,
      uploadFile: string | null = null,
    ): PerceptionResult => ({
      goalDone,
      hasBlocker,
      scores,
      destructive,
      fillValue,
      uploadFile,
      confidence: 1,
    });

    if (this.position >= this.script.length) return result(1);
    const step = this.script[this.position];
    if (step.operation === "DONE") return result(1);
    if (step.operation === "NEEDS_HUMAN") {
      if (Array.isArray(request.page.actions)) resolve(request.page, "NEEDS_HUMAN", null);
      return result(0, 1);
    }
    if (step.operation === "BLOCKED") {
      if (Array.isArray(request.page.actions)) resolve(request.page, "BLOCKED", null);
      return result(0, 0);
    }

    const hasPageActions = Array.isArray(request.page.actions);

    if (!Object.values(OPERATIONS).includes(step.operation)) {
      let matched: ActionCandidate | undefined;
      if (hasPageActions) {
        const decision = resolve(request.page, step.operation, null);
        matched = request.candidates.find((c) => sameAction(c.raw, decision.action));
      } else {
        matched = request.candidates.find(
          (c) =>
            String(c.raw.id ?? "").toUpperCase() === step.operation ||
            (step.operation === "SCROLL_DOWN" && c.raw.kind === "scroll" && Number(c.raw.delta ?? 1) > 0) ||
            (step.operation === "SCROLL_UP" && c.raw.kind === "scroll" && Number(c.raw.delta ?? -1) < 0),
        );
      }
      if (!matched) throw new PolicyError(`Scripted step not found: ${quote(step)}`);
      this.pending = request.history.length;
      scores.set(matched.key, 4);
      return result(0);
    }

    const kind = Object.entries(OPERATIONS).find(([, operation]) => operation === step.operation)?.[0];
    const matched = request.candidates.find(
      (c) =>
        c.raw.kind === kind &&
        String(c.raw.label ?? "").includes(step.label ?? "") &&
        (step.row === undefined ||
          String(c.raw.context ?? "") === step.row ||
          String(c.raw.row_heading ?? "") === step.row),
    );
    if (matched) {
      if (hasPageActions) {
        const [, targets] = actionSpace(request.page.actions as Action[]);
        for (const [target, action] of targets.get(step.operation) ?? []) {
          if (sameAction(matched.raw, action)) {
            resolve(request.page, step.operation, target);
            break;
          }
        }
      }
      this.pending = request.history.length;
      scores.set(matched.key, 4);
      return result(0, 0, kind === "fill" ? (step.text ?? null) : null, kind === "upload" ? (step.text ?? null) : null);
    }

    if (hasPageActions) {
      const [, , controls] = actionSpace(request.page.actions as Action[]);
      if (controls.has("SCROLL_DOWN")) {
        const decision = resolve(request.page, "SCROLL_DOWN", null);
        const scrollCand =
          request.candidates.find((c) => sameAction(c.raw, decision.action)) ??
          findScrollDownCandidate(request.candidates);
        if (scrollCand) {
          scores.set(scrollCand.key, 4);
          return result(0);
        }
      }
    } else {
      const scrollCand = findScrollDownCandidate(request.candidates);
      if (scrollCand) {
        scores.set(scrollCand.key, 4);
        return result(0);
      }
    }

    throw new PolicyError(`Scripted step not found: ${quote(step)}`);
  }
}
