/** Static predicate, step-id, and DAG forward-jump validation for Playbooks. */

import { parseViewport } from "../../browser/viewport.ts";
import * as check from "../../check/index.ts";
import { ExpectationError, PlaybookError } from "../../core/errors.ts";
import type { StopRule } from "../../core/types-v3.ts";

type PlaybookFallback = "jev" | "none";
const ON_FAIL = new Set(["stop", "continue_work", "human", "warn"]);
interface ValidatableStep {
  id?: string;
  what?: string;
  actor?: "agent" | "human";
  action?: string;
  target?: string;
  when?: string[];
  expect?: string[];
  then_goto?: string;
  else_goto?: string;
  next?: string;
  wait_ms?: number;
  on_fail?: string;
}

const RESERVED_TARGETS = new Set<string>(["$done", "$stop"]);
const MAX_WAIT_MS = 10_000;

export function parseWaitMs(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > MAX_WAIT_MS) {
    throw new PlaybookError(`wait_ms must be between 0 and ${MAX_WAIT_MS}, got ${String(raw)}`);
  }
  return Math.round(n);
}

export function parseMode(raw: unknown): "normal" | "read_only" {
  if (raw === undefined || raw === null) return "normal";
  // Read as normal, a misspelt read_only would let the run change things.
  if (raw === "normal" || raw === "read_only") return raw;
  throw new PlaybookError(`mode must be "normal" or "read_only", got ${JSON.stringify(raw)}`);
}

export function parseViewportText(raw: unknown): string | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (typeof raw !== "string") throw new PlaybookError('viewport must be a string such as "1280x720"');
  parseViewport(raw, "viewport", (message) => new PlaybookError(message));
  return raw.trim();
}

/** A copied file that keeps the id of the original would stand in for it, or be hidden by it. */
export function assertIdMatchesPath(key: "id" | "site", written: unknown, expected: string): void {
  if (typeof written !== "string" || !written.trim() || written.trim() === expected) return;
  throw new PlaybookError(`${key} is "${written.trim()}", but the path says "${expected}"`);
}

export function parseFallback(raw: unknown): PlaybookFallback | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (raw === "jev" || raw === "none") return raw;
  throw new PlaybookError(`fallback must be "jev" or "none", got ${String(raw)}`);
}

/** Statically validates predicates, step ids, DAG forward jumps, and action-specific required fields. */
export function validatePlaybookRules(input: {
  stop_if?: StopRule[];
  steps?: ValidatableStep[];
  wait_ms?: number;
  fallback?: PlaybookFallback;
  kind?: string;
}): void {
  const wrap = (fn: () => void) => {
    try {
      fn();
    } catch (error) {
      if (error instanceof ExpectationError) throw new PlaybookError(error.message);
      throw error;
    }
  };
  if (input.wait_ms !== undefined) parseWaitMs(input.wait_ms);
  if (input.fallback !== undefined) parseFallback(input.fallback);

  for (const rule of input.stop_if ?? []) {
    if (!rule.when?.length) throw new PlaybookError("stop_if rule requires a non-empty `when` array.");
    for (const w of rule.when) {
      wrap(() => check.validateExpectation(w, { allowParams: true, forbidModel: true }));
    }
  }

  const steps = input.steps ?? [];
  const indexById = new Map<string, number>();
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (step.id) {
      if (step.id.startsWith("$")) {
        throw new PlaybookError(`Step id "${step.id}" cannot start with reserved prefix "$".`);
      }
      if (indexById.has(step.id)) {
        throw new PlaybookError(`Duplicate step id "${step.id}".`);
      }
      indexById.set(step.id, i);
    }
  }

  const validateJump = (fromIdx: number, field: string, target?: string) => {
    if (!target || RESERVED_TARGETS.has(target)) return;
    const targetIdx = indexById.get(target);
    if (targetIdx === undefined) {
      throw new PlaybookError(`Step #${fromIdx + 1} ${field}="${target}" references an unknown step id.`);
    }
    if (targetIdx <= fromIdx) {
      throw new PlaybookError(
        `Step #${fromIdx + 1} ${field}="${target}" must jump forward (target index ${targetIdx + 1} <= ${fromIdx + 1}); loops are forbidden.`,
      );
    }
  };

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (step.wait_ms !== undefined) parseWaitMs(step.wait_ms);
    for (const w of step.when ?? []) {
      wrap(() => check.validateExpectation(w, { allowParams: true }));
    }
    for (const c of step.expect ?? []) {
      wrap(() => check.validateExpectation(c, { allowParams: true }));
    }
    if (step.action === "checkpoint") {
      if (!step.expect?.length) {
        throw new PlaybookError(`Step #${i + 1} (action="checkpoint") requires non-empty \`expect\`.`);
      }
      if (step.on_fail && !ON_FAIL.has(step.on_fail)) {
        throw new PlaybookError(`Step #${i + 1} on_fail must be one of ${[...ON_FAIL].join(", ")}.`);
      }
      if (step.on_fail === "continue_work" && input.kind === "e2e") {
        throw new PlaybookError(`Step #${i + 1}: an e2e playbook cannot use on_fail="continue_work".`);
      }
    }
    if (step.action === "branch") {
      if (!step.when?.length) {
        throw new PlaybookError(`Step #${i + 1} (action="branch") requires non-empty \`when\`.`);
      }
      if (!step.then_goto && !step.else_goto) {
        throw new PlaybookError(`Step #${i + 1} (action="branch") requires \`then_goto\` or \`else_goto\`.`);
      }
    }
    validateJump(i, "then_goto", step.then_goto);
    validateJump(i, "else_goto", step.else_goto);
    validateJump(i, "next", step.next);
  }
}

/** An approved playbook says what must hold at the end, or, for a `workflow`, why it cannot. */
export function requireFinalCheckpoint(pb: {
  id: string;
  kind?: string;
  step_specs: { action?: string }[];
  no_checkpoint_reason?: string;
}): void {
  if (pb.step_specs.at(-1)?.action === "checkpoint") return;
  const add = 'end `steps` with an `action = "checkpoint"` step that has `expect`';
  if (pb.kind === "e2e")
    throw new PlaybookError(`Cannot approve e2e playbook "${pb.id}" without a final check: ${add}.`);
  if (!pb.no_checkpoint_reason) {
    throw new PlaybookError(
      `Cannot approve "${pb.id}" without a final check: ${add}, or say in \`no_checkpoint_reason\` why completion cannot be checked.`,
    );
  }
}
