/**
 * The PressGate (docs/design/press-safety.md section 5): the one check every mutating press passes
 * before Browser.act — ledger table first, then the confirmation Jev is asked when the stage-1
 * triggers say so. Judgement rules stay today's (classifyActionRisk tiers via press-ref.ts).
 */

import type { Action, ControlRef, Page, PressEntry } from "../core/types.ts";
import { isFinalizingClick } from "./action-risk.ts";
import type { Attempt } from "./attempt.ts";
import { type AgentResult, ESCALATE, UNCERTAIN } from "./outcomes.ts";
import { askCommitCheck } from "./press-check.ts";
import type { PressLedger } from "./press-ledger.ts";
import {
  controlRefOf,
  type GateHints,
  GateRefused,
  goalHashOf,
  inputsDiffer,
  inputsHashOf,
  type PressEffect,
  pressEffectOf,
  urlOf,
  valueHashOf,
} from "./press-ref.ts";

export { PressLedger } from "./press-ledger.ts";
export {
  compareControlRef,
  controlRefOf,
  type GateHints,
  GateRefused,
  goalHashOf,
  inputsDiffer,
  inputsHashOf,
  isMutatingKind,
  pressEffectOf,
} from "./press-ref.ts";
export type { ControlRef, PressEntry };

export interface PressTicket {
  seq: number;
  token?: unknown;
  ref: ControlRef;
  effect: PressEffect;
}

export interface PressGateDeps {
  ledger: PressLedger;
  /** Persist the pending record before the press; false refuses the press. Absent: memory only. */
  save?: () => boolean;
  restart?: boolean;
  note?: string;
  /** Saves an upgrade seen after the fact, touching only that record; absent: `save`. */
  saveUpgrade?: (seq: number) => void;
  /** Registers the callback told of each observed non-GET request (section 4's immediate upgrade). */
  watchSent?: (callback: () => void) => void;
}

const COMMIT_POINTS = 2.5;
const INPUT_KINDS = new Set(["fill", "fill_box", "select", "upload"]);

export class PressGate {
  private readonly ledger: PressLedger;
  private readonly save?: () => boolean;
  private readonly restart: boolean;
  private readonly note?: string;
  private readonly saveUpgrade?: (seq: number) => void;

  constructor(deps: PressGateDeps) {
    this.ledger = deps.ledger;
    this.save = deps.save;
    this.restart = deps.restart ?? false;
    this.note = deps.note;
    this.saveUpgrade = deps.saveUpgrade;
    deps.watchSent?.(() => this.onObservedSend());
  }

  /**
   * A non-GET request was just observed: the last press is a commit whatever it looked like, and the
   * upgrade is saved at once, so a process loss after this point cannot leave a pending "view".
   */
  onObservedSend(): void {
    const seq = this.ledger.noteObservedSend();
    if (seq === undefined) return;
    if (this.saveUpgrade) this.saveUpgrade(seq);
    else this.save?.();
  }

  get hasRestartNote(): boolean {
    return this.restart && Boolean(this.note?.trim());
  }

  /**
   * Checks one mutating press and, when it may run, records it pending, saves, and mints the token
   * Browser.act will demand. Throws GateRefused (nothing was pressed) when it may not run.
   */
  async beforePress(
    run: Attempt,
    action: Action,
    page: Page,
    text: string | null,
    hints: GateHints = {},
  ): Promise<PressTicket> {
    const kind = String(action.kind ?? "");
    const ref = hints.ref ?? controlRefOf(action, page);
    const url = urlOf(page);
    const goalHash = goalHashOf(run.plan.goal);
    const inputsHash = inputsHashOf(page, ref);
    const listening = INPUT_KINDS.has(kind);
    const valueHash = listening ? valueHashOf(action, text) : undefined;
    const boxIsInput = ["input", "textarea", "select", "textbox", "searchbox", "spinbutton", "combobox"].includes(
      String(hints.boxTarget ?? "").toLowerCase(),
    );
    const clickLike = kind === "click" || kind === "click_box" || (kind === "fill_box" && !boxIsInput);
    let effect = pressEffectOf(action);
    if (kind === "fill_box" && clickLike) {
      effect = isFinalizingClick({ ...action, kind: "click" }) ? "commit" : "view";
    }

    // Nothing says what such a point does, so it is a commit (press-safety sections 2 and 5).
    if (hints.visionTarget && clickLike) effect = "commit";

    let ledgerPrior: PressEntry | undefined;
    let ledgerCheck = false;
    const priors = this.ledger.priorsFor(ref, url, (page.actions ?? []) as Action[]);
    const prior = [...priors].reverse().find((e) => e.state !== "not_sent");
    const askedLeft = this.ledger.askedLeft(ref, url, goalHash, (page.actions ?? []) as Action[]);

    const tableKinds = clickLike || kind === "upload";
    if (tableKinds) {
      if (clickLike || effect === "commit") {
        const otherStep =
          prior !== undefined &&
          prior.step !== undefined &&
          hints.playbookStep !== undefined &&
          prior.step !== hints.playbookStep &&
          prior.attempt === run.number;
        if (prior && !otherStep && askedLeft === 0) {
          if (prior.state === "unknown" || prior.state === "pending") {
            if (prior.attempt === run.number) {
              throw new GateRefused(
                UNCERTAIN,
                `Not pressed: the last press of "${ref.label}" may or may not have happened, so pressing it again could send it twice. Check whether it went through before going on.`,
              );
            }
            ledgerPrior = prior;
            ledgerCheck = true;
          } else if (prior.state === "sent") {
            // A send whose inputs are known to differ from these is another request (a corrected
            // resubmit). Every earlier send counts, not just the latest one.
            const repeated = [...priors]
              .reverse()
              .find((e) => e.state === "sent" && !inputsDiffer(e.inputsHash, inputsHash));
            if (repeated) {
              const sameInputs = inputsHash !== null && repeated.inputsHash === inputsHash;
              const sameFile = kind === "upload" && repeated.valueHash === valueHash;
              if (repeated.changed === false && sameInputs && sameFile && !this.hasRestartNote) {
                throw this.escalateRepeat(ref);
              }
              if (repeated.changed === false && sameInputs && !listening && !this.hasRestartNote) {
                throw this.escalateRepeat(ref);
              }
              ledgerPrior = repeated;
              ledgerCheck = true;
            }
          }
        }
        if (!prior && ref.node === 0 && clickLike) {
          const unknownElement = this.ledger.hasElementUnknownCommit(url);
          if (unknownElement) {
            ledgerPrior = unknownElement;
            ledgerCheck = true;
          }
        }
      }
    } else if (prior) {
      // fill / select against a committed prior for the same field (section 5): no commit_check.
      const sameValue = valueHash !== null && valueHash !== undefined && prior.valueHash === valueHash;
      const unknowable = valueHash === null;
      if ((sameValue || unknowable) && askedLeft === 0 && !this.hasRestartNote) {
        throw new GateRefused(
          ESCALATE,
          `Not pressed: "${ref.label}" already sent this value. To send it again pass restart: true with a note explaining why.`,
        );
      }
    }

    const isCommit = effect === "commit";
    // A fill/select is only a commit once communication is observed; before that the table above is all.
    if (hints.playbookStep !== undefined && tableKinds) {
      if (ledgerCheck) {
        if (!this.hasRestartNote) {
          throw new GateRefused(
            ESCALATE,
            `Not pressed: "${ref.label}" was already pressed in this attempt. To press it again pass restart: true with a note explaining why.`,
          );
        }
        await this.requireCommitCheck(run, action, page, ref, hints, ledgerPrior);
      }
    } else if (isCommit || clickLike) {
      // The hints only matter for a commit: the question asks about a state change, so a view or
      // local click would be refused for not being one.
      const wantsCheck =
        ledgerCheck ||
        (isCommit &&
          !hints.commitCheckDone &&
          ((hints.score !== undefined && hints.score < COMMIT_POINTS) ||
            (hints.competingRefs?.length ?? 0) > 0 ||
            (hints.competingLabels?.length ?? 0) > 0 ||
            (hints.destructive ?? 0) >= 0.5 ||
            hints.vision === true));
      if (wantsCheck) await this.requireCommitCheck(run, action, page, ref, hints, ledgerPrior);
    }

    const entry = this.ledger.recordPending({
      ref,
      url,
      goalHash,
      call: this.ledger.call,
      attempt: run.number,
      ...(hints.playbookStep !== undefined ? { step: hints.playbookStep } : {}),
      effect,
      inputsHash,
      ...(valueHash !== undefined ? { valueHash } : {}),
      scan: hints.scan === true,
    });
    if (this.save && !this.save()) {
      this.ledger.markNotSent(entry.seq);
      throw new GateRefused(
        ESCALATE,
        `Not pressed: "${ref.label}" was not pressed because its press record could not be saved first.`,
      );
    }
    try {
      run.throwIfAborted();
    } catch (error) {
      // Stopped before the press: nothing ran (section 4).
      this.ledger.markNotSent(entry.seq);
      this.save?.();
      throw error;
    }
    run.recorder.event("press_gate", {
      attempt: run.number,
      seq: entry.seq,
      kind,
      label: ref.label,
      scope: ref.scope || undefined,
      effect,
      ...(ledgerPrior ? { prior_seq: ledgerPrior.seq, prior_state: ledgerPrior.state } : {}),
    });
    const token = run.browser.mintPressToken?.();
    return { seq: entry.seq, token, ref, effect };
  }

  private escalateRepeat(ref: ControlRef): GateRefused {
    return new GateRefused(
      ESCALATE,
      `Not pressed: "${ref.label}" was already sent and the page did not change, so pressing it again would send it twice. If it must be sent again, pass restart: true with a note explaining why.`,
    );
  }

  /** Settles a recorded press after the act: sent (with what changed) or not sent. */
  afterPress(seq: number, outcome: { sent: boolean; changed: boolean | null }): void {
    if (outcome.sent) {
      this.ledger.upgradeToCommit(seq);
      this.ledger.markSent(seq, outcome.changed);
    } else {
      this.ledger.markSent(seq, outcome.changed);
    }
  }

  markNotSent(seq: number, token?: unknown, browser?: Attempt["browser"]): void {
    this.ledger.markNotSent(seq);
    // The caller may stop here without saving (a drilldown read), which would leave "pending" on disk.
    this.save?.();
    browser?.dropPressToken?.(token);
  }

  markUnknown(seq: number): void {
    this.ledger.markUnknown(seq);
  }

  /** Settles a press whose act threw: a stale refusal means nothing ran, anything else may have. */
  settleActFailure(ticket: PressTicket, browser: Attempt["browser"], error: unknown): void {
    if (error instanceof Error && error.name === "StalePage") {
      this.markNotSent(ticket.seq, ticket.token, browser);
    } else {
      this.markUnknown(ticket.seq);
    }
  }

  /** The finished result for a refused press, or null when `error` is not a refusal. */
  refusalResult(run: Attempt, error: unknown): AgentResult | null {
    return error instanceof GateRefused ? run.finish(error.outcome, error.detail) : null;
  }

  noteObservedSend(): void {
    this.ledger.noteObservedSend();
  }

  private async requireCommitCheck(
    run: Attempt,
    action: Action,
    page: Page,
    ref: ControlRef,
    hints: GateHints,
    prior?: PressEntry,
  ): Promise<void> {
    await askCommitCheck(run, action, page, ref, hints, prior, this.note);
  }
}
