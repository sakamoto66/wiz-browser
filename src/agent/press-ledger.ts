/** The PressLedger (docs/design/press-safety.md section 4): every press that can change a page, in order. */

import type { Action, ControlRef, Plan, PressEntry, PressLedgerData, PressSummary } from "../core/types.ts";
import { compareControlRef, goalHashOf, type PressEffect, refKeyOf, stillObserved } from "./press-ref.ts";

/** Loads the ledger kept in the plan, or starts a new one. Entries and counts live in plan.press_ledger. */
export class PressLedger {
  entries: PressEntry[];
  counts: PressLedgerData["counts"];
  nextSeq: number;
  call: number;
  goalHash: string;
  private readonly plan: Plan | null;
  private readonly noUpgrade = new Set<number>();

  constructor(plan?: Plan | null, goal = "") {
    const data = plan?.press_ledger;
    this.plan = plan ?? null;
    this.entries = data?.entries ? (JSON.parse(JSON.stringify(data.entries)) as PressEntry[]) : [];
    this.counts = data?.counts ? (JSON.parse(JSON.stringify(data.counts)) as PressLedgerData["counts"]) : [];
    this.nextSeq = data?.nextSeq ?? 1;
    this.call = data?.call ?? 0;
    this.goalHash = goalHashOf(goal || plan?.goal || "");
  }

  static fromData(data: PressLedgerData | undefined): PressLedger {
    const fakePlan: Plan = { goal: "", values: [], press_ledger: data };
    return new PressLedger(fakePlan);
  }

  /** What a kept session carries: hashes that could be brute-forced from short values are dropped. */
  static stripForKept(data: PressLedgerData): PressLedgerData {
    return {
      ...data,
      entries: data.entries.map(({ inputsHash: _drop, valueHash: _dropValue, ...entry }) => ({
        ...entry,
        inputsHash: null,
      })),
    };
  }

  sync(): void {
    if (this.plan) this.plan.press_ledger = this.toJSON();
  }

  toJSON(): PressLedgerData {
    return { v: 1, nextSeq: this.nextSeq, call: this.call, entries: this.entries, counts: this.counts };
  }

  beginCall(): number {
    this.call += 1;
    this.sync();
    return this.call;
  }

  recordPending(input: {
    ref: ControlRef;
    url: string;
    goalHash: string;
    call: number;
    attempt: number;
    step?: number;
    effect: PressEffect;
    inputsHash: string | null;
    valueHash?: string | null;
    scan?: boolean;
  }): PressEntry {
    const entry: PressEntry = {
      seq: this.nextSeq,
      ref: input.ref,
      url: input.url,
      goalHash: input.goalHash,
      call: input.call,
      attempt: input.attempt,
      ...(input.step !== undefined ? { step: input.step } : {}),
      effect: input.effect,
      inputsHash: input.inputsHash,
      ...(input.valueHash !== undefined ? { valueHash: input.valueHash } : {}),
      state: "pending",
      changed: null,
    };
    this.nextSeq += 1;
    this.entries.push(entry);
    if (input.scan && entry.effect === "view") this.noUpgrade.add(entry.seq);
    this.sync();
    return entry;
  }

  bySeq(seq: number): PressEntry | undefined {
    return this.entries.find((e) => e.seq === seq);
  }

  markSent(seq: number, changed: boolean | null): void {
    const entry = this.bySeq(seq);
    if (!entry) return;
    entry.state = "sent";
    entry.changed = changed;
    this.sync();
  }

  markNotSent(seq: number): void {
    const entry = this.bySeq(seq);
    if (!entry) return;
    entry.state = "not_sent";
    entry.changed = false;
    this.sync();
  }

  markUnknown(seq: number): void {
    const entry = this.bySeq(seq);
    if (!entry) return;
    entry.state = "unknown";
    this.sync();
  }

  upgradeToCommit(seq: number): void {
    const entry = this.bySeq(seq);
    if (!entry || entry.effect === "commit" || this.noUpgrade.has(seq)) return;
    entry.effect = "commit";
    this.sync();
  }

  /**
   * A non-GET request was observed for the last press: it is a commit, whatever it looked like before.
   * Returns that press's number when this changed it.
   */
  noteObservedSend(): number | undefined {
    // A press that never ran sent nothing: the request is the one before it.
    const last = this.entries.findLast((e) => e.state !== "not_sent");
    if (!last || last.effect === "commit") return undefined;
    this.upgradeToCommit(last.seq);
    return this.bySeq(last.seq)?.effect === "commit" ? last.seq : undefined;
  }

  /** Committed priors for this control on this URL (same = decided, unknown = treated as same below). */
  priorsFor(ref: ControlRef, url: string, pageActions?: Action[]): PressEntry[] {
    return this.entries.filter(
      (e) => e.effect === "commit" && e.url === url && compareControlRef(e.ref, ref, pageActions) !== "different",
    );
  }

  matching(ref: ControlRef, url: string, pageActions?: Action[]): PressEntry[] {
    return this.entries.filter((e) => e.url === url && compareControlRef(e.ref, ref, pageActions) !== "different");
  }

  hasElementUnknownCommit(url: string): PressEntry | undefined {
    return [...this.entries]
      .reverse()
      .find((e) => e.effect === "commit" && e.state !== "not_sent" && e.url === url && e.ref.node === 0);
  }

  registerAsked(ref: ControlRef, url: string, goalHash: string, asked: number, pageActions?: Action[]): void {
    if (asked <= 0) return;
    const counted = this.counts.filter((c) => c.url === url && c.goalHash === goalHash);
    const own = counted.find((c) => refKeyOf(c.ref) === refKeyOf(ref));
    // The same control under a new key (its row text changed): the count moves, it is not granted again.
    const moved =
      own ??
      counted.find(
        (c) => compareControlRef(c.ref, ref, pageActions) !== "different" && !stillObserved(c.ref, pageActions),
      );
    if (moved && !own) {
      // A control already pressed in its own right takes over no other control's count.
      if (this.entries.some((e) => e.url === url && e.state !== "not_sent" && refKeyOf(e.ref) === refKeyOf(ref)))
        return;
      moved.ref = ref;
    }
    if (moved) moved.asked = Math.max(moved.asked, asked);
    else this.counts.push({ ref, url, goalHash, asked });
    this.sync();
  }

  /** Presses the goal still asks for of this control: asked minus presses already made (any call). */
  askedLeft(ref: ControlRef, url: string, goalHash: string, pageActions?: Action[]): number {
    const count = this.counts.find(
      (c) => c.url === url && c.goalHash === goalHash && refKeyOf(c.ref) === refKeyOf(ref),
    );
    if (!count) return 0;
    const made = this.matching(ref, url, pageActions).filter(
      (e) => e.goalHash === goalHash && e.state !== "not_sent",
    ).length;
    return Math.max(0, count.asked - made);
  }

  hasCommitOrUpload(): boolean {
    return this.entries.some((e) => e.effect === "commit" && e.state !== "not_sent");
  }

  hasUncertain(): boolean {
    return this.entries.some((e) => e.state === "unknown" || e.state === "pending");
  }

  uncertainThisAttempt(attempt: number): boolean {
    return this.entries.some((e) => e.attempt === attempt && (e.state === "unknown" || e.state === "pending"));
  }

  committed(): boolean {
    return this.entries.some((e) => e.effect === "commit" && e.state !== "not_sent");
  }

  summary(): PressSummary[] {
    return this.entries
      .filter((e) => e.effect === "commit" && e.state !== "not_sent")
      .map((e) => ({
        seq: e.seq,
        label: e.ref.label,
        url: e.url,
        scope: e.ref.scope,
        state: e.state,
        changed: e.changed,
      }));
  }
}
