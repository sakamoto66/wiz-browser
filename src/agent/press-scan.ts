/** The scan-side face of the press gate (press-safety section 5): record before, settle after. */

import type { Action, Page } from "../core/types.ts";
import type { Attempt } from "./attempt.ts";
import { GateRefused, type PressGate } from "./press-gate.ts";

/** The scan-side face of the gate: record before, settle after, refuse without pressing. */
export interface ScanPressGate {
  before(
    action: Action,
    page: Page,
    text: string | null,
  ): Promise<{ seq: number; token?: unknown } | { refused: string }>;
  after(seq: number, sent: boolean): void;
  fail(seq: number, token: unknown): void;
  unknown(seq: number): void;
}

export function scanPressGate(run: Attempt, gate: PressGate): ScanPressGate {
  return {
    async before(action, page, text) {
      try {
        const ticket = await gate.beforePress(run, action, page, text, { scan: true });
        return { seq: ticket.seq, token: ticket.token };
      } catch (error) {
        if (error instanceof GateRefused) return { refused: error.detail };
        throw error;
      }
    },
    after(seq, sent) {
      gate.afterPress(seq, { sent, changed: null });
    },
    fail(seq, token) {
      gate.markNotSent(seq, token, run.browser);
    },
    unknown(seq) {
      gate.markUnknown(seq);
    },
  };
}
