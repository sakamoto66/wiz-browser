/** Attempt-local mutable agent state with state-scoped failure memory (Layer 1). */

import type { HelperReplanAdvice, LastActionDiff } from "../core/types.ts";
import { CycleMemory } from "./cycles.ts";
import type { ScanMode } from "./goal-intent.ts";

export interface CollectedEvidence {
  key?: string;
  url: string;
  title: string;
  text: string;
}

/** Tracks per-attempt progress, state-scoped no-effect memory, blur reverts, and collected evidence. */
export class AgentState {
  readonly noEffectCount = new Map<string, number>();
  readonly clickedOnce = new Map<string, number>();
  /** Presses the goal asks of a control, by label (goal-intent.ts), and every click made, by signature. */
  readonly pressCounts = new Map<string, number>();
  readonly presses = new Map<string, number>();
  readonly valueCache = new Map<string, string>();
  readonly revertedFillLabels = new Set<string>();
  readonly signInBlockedUrls = new Set<string>();
  /** Jev's reading of the goal, asked once a page calls for it (goal-intent.ts). */
  scanMode?: ScanMode | null;
  separateJobs?: boolean;
  /** Controls that led to a sign-in wall the run went back from; they are not used again. */
  readonly walledSigs = new Set<string>();
  private lastSig = "";
  readonly urlVisits = new Map<string, number>();
  newlyAppearedSigs = new Set<string>();
  searchBoxFilled = false;
  searchSubmitted = false;
  consecutiveNoChange = 0;
  stuckHint: string | null = null;
  strategicReplan: HelperReplanAdvice | null = null;
  replansUsed = 0;
  reviewsScanned = false;
  ordersScanned = false;
  listScanDone = false;
  readonly collectedEvidence: CollectedEvidence[] = [];
  readonly cycles = new CycleMemory();
  /** Address and goal pairs already searched for the control the goal names. */
  readonly searched = new Set<string>();

  recordUrlVisit(url: string): number {
    const next = (this.urlVisits.get(url) ?? 0) + 1;
    this.urlVisits.set(url, next);
    return next;
  }

  /** Updates state-scoped failure memory from an executed step's diff. */
  noteStepDiff(
    url: string,
    sig: string,
    kind: string,
    diff: Pick<LastActionDiff, "pageChanged" | "newlyAppearedSigs">,
  ): void {
    this.lastSig = sig;
    // A press the Vision fallback made counts as a press of the control it landed on.
    const pressed = sig.replace(/^click_box:/, "click:");
    if (pressed.startsWith("click:")) this.presses.set(pressed, (this.presses.get(pressed) ?? 0) + 1);
    this.newlyAppearedSigs = new Set(diff.newlyAppearedSigs);
    const progressed = diff.pageChanged || diff.newlyAppearedSigs.length > 0;
    if (!progressed) {
      this.noEffectCount.set(sig, (this.noEffectCount.get(sig) ?? 0) + 1);
      this.consecutiveNoChange += 1;
      return;
    }
    this.noEffectCount.clear();
    this.consecutiveNoChange = 0;
    this.stuckHint = null;
    if (kind === "click") {
      const clickKey = `${url}|${sig}`;
      this.clickedOnce.set(clickKey, (this.clickedOnce.get(clickKey) ?? 0) + 1);
    }
  }

  /** A control not to press again: it led to a sign-in wall, or was pressed as often as the goal asks. */
  barred(label: string): boolean {
    const [sig, asked] = [`click:${label}`, this.pressCounts.get(label) ?? 0];
    return this.walledSigs.has(sig) || (asked > 0 && (this.presses.get(sig) ?? 0) >= asked);
  }

  /** Counted controls and the presses sent to each, for Jev: a press that leaves the screen as it was still counts. */
  pressFacts(): { control: string; asked: number; pressed: number }[] {
    return [...this.pressCounts]
      .filter(([, asked]) => asked > 0)
      .map(([control, asked]) => ({ control, asked, pressed: this.presses.get(`click:${control}`) ?? 0 }));
  }

  noteWall(): void {
    if (this.lastSig) this.walledSigs.add(this.lastSig);
  }

  noteActionError(sig: string): void {
    this.noEffectCount.set(sig, (this.noEffectCount.get(sig) ?? 0) + 1);
    this.consecutiveNoChange += 1;
  }

  markRevertedFill(label: string): void {
    const clean = label.trim();
    if (clean) this.revertedFillLabels.add(clean);
  }

  valueKey(label: unknown, placeholder?: unknown, url?: unknown): string {
    const l = String(label ?? "");
    const p = String(placeholder ?? "");
    return url ? `${String(url)}|${l}|${p}` : `${l}|${p}`;
  }

  getCachedValue(label: unknown, placeholder?: unknown, url?: unknown): string | undefined {
    if (url) {
      const scoped = this.valueCache.get(this.valueKey(label, placeholder, url));
      if (scoped !== undefined) return scoped;
    }
    return this.valueCache.get(this.valueKey(label, placeholder));
  }

  setCachedValue(label: unknown, placeholder: unknown, value: string, url?: unknown): void {
    this.valueCache.set(this.valueKey(label, placeholder), value);
    if (url) this.valueCache.set(this.valueKey(label, placeholder, url), value);
  }

  noteFill(action: Record<string, unknown>, value: string, url?: string): void {
    this.setCachedValue(action.label, action.placeholder, value, url);
    if (action.role === "searchbox" || /search|destination/i.test(String(action.label ?? ""))) {
      this.searchBoxFilled = true;
      this.searchSubmitted = false;
    }
  }

  noteClick(action: Record<string, unknown>): void {
    if (this.searchBoxFilled && /find|search/i.test(String(action.label ?? ""))) {
      this.searchSubmitted = true;
    }
  }

  addEvidence(entry: CollectedEvidence): boolean {
    const key = entry.key ?? `${entry.url}|${entry.text.slice(0, 200)}|${entry.text.length}`;
    if (this.collectedEvidence.some((item) => (item.key ?? "") === key)) return false;
    this.collectedEvidence.push({ ...entry, key });
    return true;
  }

  /** Puts `entry` in place of everything captured from its page. */
  replaceEvidence(entry: CollectedEvidence): void {
    const page = (url: string) => url.split("#")[0];
    const others = this.collectedEvidence.filter((item) => page(item.url) !== page(entry.url));
    this.collectedEvidence.splice(0, this.collectedEvidence.length, ...others, entry);
  }
}
