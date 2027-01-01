/** The one-time press token a session browser demands of mutating acts (press-safety section 5). */

import { MUTATING_PRESS_KINDS, UnrecordedPress } from "../core/types.ts";

export class PressTokenGate {
  private enforced = false;
  private pending: object | null = null;

  /** Session browsers run gated: a mutating act needs the ledger's one-time token. */
  require(): void {
    this.enforced = true;
  }

  /** The dedicated issuing mouth for paths with no ledger of their own (doctor): one token, used once. */
  mint(): object {
    this.pending = {};
    return this.pending;
  }

  /** Forgets a minted token that will not be spent (the press was stopped before it ran). */
  drop(token: unknown): void {
    if (this.pending !== null && token === this.pending) this.pending = null;
  }

  check(kind: unknown, token: unknown): void {
    if (!this.enforced || !MUTATING_PRESS_KINDS.has(String(kind ?? ""))) return;
    if (this.pending === null || token !== this.pending) {
      throw new UnrecordedPress(
        `Refused to run ${String(kind ?? "action")} without a recorded press (no one-time gate token)`,
      );
    }
    this.pending = null;
  }
}
