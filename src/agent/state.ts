/** Attempt-local mutable agent state with state-scoped failure memory (Layer 1). */

import type { CorrectedFillFact, LastActionDiff } from "../core/types.ts";
import { CycleMemory } from "./cycles.ts";
import type { ScanMode } from "./goal-intent.ts";

const SORT_URL_PARAMS = new Set(["product_list_dir", "product_list_order", "dir", "sort", "order"]);
const SORT_DIR_SIG_RE = /^click:set (ascending|descending) direction$/i;
const SUBMIT_CLICK_SIG_RE = /^click:(?:invite|save|submit|confirm|add|create|send)\b/i;

function sortBaseUrl(url: string): string {
  try {
    const parsed = new URL(url);
    for (const key of [...parsed.searchParams.keys()]) {
      if (SORT_URL_PARAMS.has(key.toLowerCase())) parsed.searchParams.delete(key);
    }
    return parsed.href;
  } catch {
    return url.split("?")[0] ?? url;
  }
}

/** Tracks per-attempt progress, state-scoped no-effect memory and blur reverts. */
export class AgentState {
  readonly noEffectCount = new Map<string, number>();
  readonly clickedOnce = new Map<string, number>();
  /** URL-scoped clicks that sent a mutating request without changing DOM (immune to intermediate menu/UI clicks). */
  readonly silentMutationClicks = new Set<string>();
  /** Click controls that only changed on-page content without changing URL, title, tabs, or visible controls. */
  readonly inPlaceRepeatable = new Set<string>();
  /** Presses the goal asks of a control, by label (goal-intent.ts), and every click made, by signature. */
  readonly pressCounts = new Map<string, number>();
  readonly presses = new Map<string, number>();
  readonly valueCache = new Map<string, string>();
  private readonly urlValueKeys = new Map<string, Set<string>>();
  readonly revertedFillLabels = new Set<string>();
  /** Fields a fill left holding a third value (page-facts §4), by label; cleared when a later fill sticks. */
  private readonly correctedFillByLabel = new Map<string, CorrectedFillFact>();
  /** Corrections per field-by-typed-value: the second identical correction counts as entered (see execute). */
  private readonly correctedFillCounts = new Map<string, number>();
  readonly signInBlockedUrls = new Set<string>();
  /** Jev's reading of the goal, asked once a page calls for it (goal-intent.ts). */
  scanMode?: ScanMode | null;
  separateJobs?: boolean;
  /** Controls that led to a sign-in wall the run went back from; they are not used again. */
  readonly walledSigs = new Set<string>();
  private lastSig = "";
  newlyAppearedSigs = new Set<string>();
  searchBoxFilled = false;
  searchSubmitted = false;
  consecutiveNoChange = 0;
  reviewsScanned = false;
  ordersScanned = false;
  listScanDone = false;
  /** Premature completions sent back to Jev by the done gate or a finish outside it. */
  verifyRejections = 0;
  /** Suppresses the goal's `Stop when … is shown` shortcut once final checkpoints reject it. */
  explicitStopRejected = false;
  drilldownDone = false;
  readonly drilldownCheckedUrls = new Set<string>();
  readonly sortDeferCount = new Map<string, number>();
  readonly sortDirClicks = new Map<string, number>();
  /** Last non-zero scroll direction (+1 down, -1 up) and consecutive direction reversals per URL. */
  readonly lastScrollDir = new Map<string, number>();
  readonly scrollReversals = new Map<string, number>();
  visualIntent?: { needsVisual: boolean; visualQuestion: boolean };
  visualDoneRejects = 0;
  auxVisionCalls = 0;
  /** Number of state-changing actions executed in this attempt (for mutation-goal completion invariant). */
  mutationsExecuted = 0;
  /** Times a read-only completion claim (aux_visual / aux_replan) was rejected for a mutation goal with 0 mutations. */
  noMutationDoneRejects = 0;
  /** Extracted/raw rows preserved from non-terminal section scans (such as orders) for Jev and DoResult. */
  scannedSectionData?: string;
  readonly listCheckedUrls = new Set<string>();
  readonly cycles = new CycleMemory();
  /** Address and goal pairs already searched for the control the goal names. */
  readonly searched = new Set<string>();

  /** Clears cached fill values associated with `url` once an option is selected or a form is submitted. */
  clearValueCacheForUrl(url: string): void {
    const keys = this.urlValueKeys.get(url);
    if (keys) {
      for (const k of keys) this.valueCache.delete(k);
      this.urlValueKeys.delete(url);
    }
    const prefix = `${url}|`;
    for (const key of [...this.valueCache.keys()]) {
      if (key.startsWith(prefix)) this.valueCache.delete(key);
    }
  }

  /** Resets non-"Open " click penalties on `url` once form progress (`fill`/`select`/`option`) advances the workflow. */
  resetClicksForUrl(url: string): void {
    const prefix = `${url}|`;
    for (const key of [...this.clickedOnce.keys()]) {
      if (key.startsWith(prefix) && !key.slice(prefix.length).startsWith("click:Open ")) {
        this.clickedOnce.delete(key);
      }
    }
  }

  /** Updates state-scoped failure memory from an executed step's diff. */
  noteStepDiff(
    url: string,
    sig: string,
    kind: string,
    diff: Pick<LastActionDiff, "pageChanged" | "newlyAppearedSigs"> &
      Partial<Pick<LastActionDiff, "disappearedSigs" | "urlChanged" | "titleChanged" | "tabsDelta">> & {
        /** False when `pageChanged` came only from `sent_request` or an off-viewport AJAX append. */
        domChanged?: boolean;
        /** Wheel/container scroll delta (>0 down, <0 up) when `kind` is scroll/scroll_element. */
        scrollDelta?: number;
      },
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
    if (kind === "scroll" || kind === "scroll_element") {
      const delta = diff.scrollDelta ?? 0;
      const dir = delta > 0 || /scroll down/i.test(sig) ? 1 : delta < 0 || /scroll up/i.test(sig) ? -1 : 0;
      if (dir !== 0) {
        const prevDir = this.lastScrollDir.get(url) ?? 0;
        if (prevDir !== 0 && prevDir !== dir) {
          this.scrollReversals.set(url, (this.scrollReversals.get(url) ?? 0) + 1);
        }
        this.lastScrollDir.set(url, dir);
      }
      return;
    }
    this.lastScrollDir.delete(url);
    this.scrollReversals.delete(url);
    if (kind === "fill" || kind === "select") {
      this.resetClicksForUrl(url);
    }
    if (kind === "click") {
      const clickKey = `${url}|${sig}`;
      this.clickedOnce.set(clickKey, (this.clickedOnce.get(clickKey) ?? 0) + 1);
      if (SUBMIT_CLICK_SIG_RE.test(sig)) this.clearValueCacheForUrl(url);
      if (SORT_DIR_SIG_RE.test(sig)) {
        const base = sortBaseUrl(url);
        this.sortDirClicks.set(base, (this.sortDirClicks.get(base) ?? 0) + 1);
      }
      const inPlaceTextUpdate =
        (diff.domChanged ?? diff.pageChanged) &&
        diff.urlChanged === false &&
        diff.titleChanged === false &&
        diff.tabsDelta === 0 &&
        diff.newlyAppearedSigs.length === 0 &&
        diff.disappearedSigs?.length === 0;
      if (inPlaceTextUpdate) this.inPlaceRepeatable.add(clickKey);
    }
  }

  sortToggleCount(url: string): number {
    return this.sortDirClicks.get(sortBaseUrl(url)) ?? 0;
  }

  /** A control not to press again: it led to a sign-in wall, sent a silent mutation on this URL, or hit its press cap. */
  barred(label: string, url?: string): boolean {
    const [sig, asked] = [`click:${label}`, this.pressCounts.get(label) ?? 0];
    return (
      this.walledSigs.has(sig) ||
      (url !== undefined && this.silentMutationClicks.has(`${url}|${sig}`)) ||
      (asked > 0 && (this.presses.get(sig) ?? 0) >= asked)
    );
  }

  noteSilentMutationClick(url: string, sig: string): void {
    this.silentMutationClicks.add(`${url}|${sig}`);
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

  noteCorrectedFill(fact: CorrectedFillFact): void {
    const clean = fact.label.trim();
    if (!clean) return;
    this.correctedFillByLabel.set(clean, { ...fact, label: clean });
    const key = `${clean}\n${fact.typed}`;
    this.correctedFillCounts.set(key, (this.correctedFillCounts.get(key) ?? 0) + 1);
  }

  /** How often this exact value was corrected in this field; 2 or more means the caller stops re-entering it. */
  correctedFillCount(label: string, typed: string): number {
    return this.correctedFillCounts.get(`${label.trim()}\n${typed}`) ?? 0;
  }

  clearCorrectedFill(label: string): void {
    const clean = label.trim();
    this.correctedFillByLabel.delete(clean);
    for (const key of [...this.correctedFillCounts.keys()]) {
      if (key.startsWith(`${clean}\n`)) this.correctedFillCounts.delete(key);
    }
  }

  correctedFillFacts(): CorrectedFillFact[] {
    return [...this.correctedFillByLabel.values()];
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
    const bare = this.valueKey(label, placeholder);
    this.valueCache.set(bare, value);
    if (url) {
      const u = String(url);
      const scoped = this.valueKey(label, placeholder, u);
      this.valueCache.set(scoped, value);
      let keys = this.urlValueKeys.get(u);
      if (!keys) {
        keys = new Set();
        this.urlValueKeys.set(u, keys);
      }
      keys.add(bare);
      keys.add(scoped);
    }
  }

  noteFill(action: Record<string, unknown>, value: string, url?: string): void {
    this.setCachedValue(action.label, action.placeholder, value, url);
    if (action.role === "searchbox" || /search|destination/i.test(String(action.label ?? ""))) {
      this.searchBoxFilled = true;
      this.searchSubmitted = false;
    }
  }

  noteClick(action: Record<string, unknown>, url?: string): void {
    if (this.searchBoxFilled && /find|search/i.test(String(action.label ?? ""))) {
      this.searchSubmitted = true;
    }
    if (action.role === "option" && url) {
      this.resetClicksForUrl(url);
      this.clearValueCacheForUrl(url);
    }
  }
}
