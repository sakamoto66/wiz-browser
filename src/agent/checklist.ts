/**
 * The host agent's checklist: items without an order, each with a prerequisite and a way to see it done.
 *
 * Code judges the items whose `done_when` is a `check` expectation; the rest are put to Jev as `done_<id>`
 * questions alongside the next choice. State items are judged again on every page, event items stay done once
 * seen done; they and finished scans are what the next call carries over. A checklist that cannot advance stops the
 * attempt, so the host agent can edit or excuse items.
 */

import { evaluate, parseExpectation } from "../check/index.ts";
import { unmetRequires } from "../core/checklist.ts";
import type {
  ChecklistReport,
  ClaimVerdict,
  ExemptionSuggestion,
  Item,
  ItemActor,
  ItemKind,
  Page,
  Plan,
} from "../core/types.ts";
import { isScan } from "./scan-carry.ts";

/** A longer checklist does not fit a request, and is a sign the host agent should split the work. */
export const MAX_ITEMS = 30;
/** `done_<id>` questions per selection request; the rest are asked on later pages. */
const MAX_DONE_QUESTIONS = 8;
/** Steps without a new item done before the attempt stops (placeholder until an experiment fixes it). */
const STEPS_WITHOUT_PROGRESS = 8;
/** Times one item may be chosen without becoming done before the attempt stops (placeholder). */
const CHOICES_PER_ITEM = 3;
/** The no-ready recovery question is asked at most this many times before the loop stops. */
const MAX_NO_READY_PICKS = 2;

const ACTORS = new Set<ItemActor>(["agent", "human", "host"]);
const KINDS = new Set<ItemKind>(["act", "condition", "compare", "collect", "read"]);
const TYPES = new Set(["state", "event"]);
const ID = /^[A-Za-z0-9_-]{1,32}$/;

type Mark = "done" | "ready" | "waiting";

/** A requirement entry is an id, or an array of ids where any one satisfies it. */
function entries(item: Item): (string | string[])[] {
  return item.requires ?? [];
}

/** Why the host agent's items cannot be used as written. Empty when they can. */
export function validateItems(items: Item[]): string[] {
  const problems: string[] = [];
  if (!Array.isArray(items)) return ["items must be an array"];
  if (items.length > MAX_ITEMS) problems.push(`${items.length} items is more than the limit of ${MAX_ITEMS}`);
  const ids = new Set<string>();
  for (const [i, item] of items.entries()) {
    if (!item || typeof item !== "object") {
      problems.push(`item ${i + 1} is not an object`);
      continue;
    }
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) problems.push(`item ${i + 1} has no id`);
    else if (!ID.test(id)) problems.push(`item "${id}" has an id that is not 1-32 letters, digits, _ or -`);
    else if (ids.has(id)) problems.push(`item "${id}" repeats an id`);
    else ids.add(id);
    if (typeof item.what !== "string" || !item.what.trim()) problems.push(`item "${id || i + 1}" has no what`);
    if (typeof item.done_when !== "string" || !item.done_when.trim()) {
      problems.push(`item "${id || i + 1}" has no done_when`);
    }
    if (item.kind !== undefined && !KINDS.has(item.kind)) {
      problems.push(`item "${id || i + 1}" has an unknown kind`);
    }
    if (item.kind_args !== undefined && (!item.kind_args || typeof item.kind_args !== "object")) {
      problems.push(`item "${id || i + 1}" has kind_args that is not an object`);
    }
    if ((item.kind === "compare" || item.kind === "collect") && !item.kind_args?.criterion?.trim()) {
      problems.push(`item "${id || i + 1}" of kind ${item.kind} requires kind_args.criterion`);
    }
    if (item.actor !== undefined && !ACTORS.has(item.actor)) {
      problems.push(`item "${id || i + 1}" has an unknown actor`);
    }
    if (item.kind === "read" && item.actor !== "host") {
      problems.push(`item "${id || i + 1}" of kind read must use actor: host`);
    }
    if (item.type !== undefined && !TYPES.has(item.type)) {
      problems.push(`item "${id || i + 1}" has an unknown type`);
    }
    if (item.requires !== undefined && !Array.isArray(item.requires)) {
      problems.push(`item "${id || i + 1}" has requires that is not an array`);
    }
  }
  for (const item of items) {
    if (!item || typeof item !== "object" || !Array.isArray(item.requires)) continue;
    for (const entry of item.requires) {
      if (typeof entry === "string") {
        if (!ids.has(entry))
          problems.push(`item "${item.id}" requires an item "${entry}" that is not in the checklist`);
        else if (entry === item.id) problems.push(`item "${item.id}" requires itself`);
      } else if (Array.isArray(entry)) {
        if (!entry.length) problems.push(`item "${item.id}" has an empty "or" requirement`);
        for (const id of entry) {
          if (typeof id !== "string" || !ids.has(id)) {
            problems.push(`item "${item.id}" requires an item "${String(id)}" that is not in the checklist`);
          } else if (id === item.id) {
            problems.push(`item "${item.id}" requires itself`);
          }
        }
      } else {
        problems.push(`item "${item.id}" has a requirement that is neither an id nor a list of ids`);
      }
    }
  }
  if (problems.length) return problems;
  // Every branch of an "or" is treated as an edge, so a cycle in any branch is caught.
  const byId = new Map(items.map((item) => [item.id, item]));
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (done.has(id)) return false;
    visiting.add(id);
    const item = byId.get(id);
    for (const entry of item ? entries(item) : []) {
      for (const next of Array.isArray(entry) ? entry : [entry]) {
        if (visit(next)) return true;
      }
    }
    visiting.delete(id);
    done.add(id);
    return false;
  };
  for (const item of items) {
    if (visit(item.id)) {
      problems.push(`item "${item.id}" is in a cycle of requirements`);
      break;
    }
  }
  return problems;
}

function isPredicate(item: Item): boolean {
  try {
    parseExpectation(item.done_when);
    return true;
  } catch {
    return false;
  }
}

export class Checklist {
  readonly items: Item[];
  private readonly plan: Plan;
  /** Event items and finished scans: the only "done" carried into the next attempt. */
  private readonly events = new Set<string>();
  /** State items seen done on the current page, or by Jev for the current page. */
  private readonly states = new Set<string>();
  private readonly verdicts = new Map<string, ClaimVerdict>();
  /** Code predicates that failed on the current page, with what was observed. */
  private readonly failed = new Map<string, string>();
  private readonly focused = new Map<string, number>();
  private lastFocus: string | null = null;
  /** Items only a sentence can judge: their done mark is stale as soon as the page changes. */
  private readonly natural = new Set<string>();
  /** Of those, the state items: their verdict is stale with the page too. An event keeps its verdict. */
  private readonly naturalState = new Set<string>();
  private pageKey: string | null = null;
  private stepsWithoutProgress = 0;
  private bestDone = 0;
  private noReadyPicks = 0;
  private stopDetail: string | null = null;
  private exemptionSuggestions: ExemptionSuggestion[] = [];

  constructor(plan: Plan) {
    this.plan = plan;
    this.items = plan.items ?? [];
    const carried = new Set(plan.checklist?.done ?? []);
    for (const item of this.items) {
      const lasting = item.type === "event" || item.actor === "human" || item.actor === "host" || isScan(item);
      if (lasting && carried.has(item.id)) {
        this.events.add(item.id);
      }
      if (!isPredicate(item)) this.natural.add(item.id);
      if (!isPredicate(item) && item.type !== "event") this.naturalState.add(item.id);
    }
    this.sync();
  }

  private item(id: string): Item | undefined {
    return this.items.find((item) => item.id === id);
  }

  private get done(): Set<string> {
    return new Set([...this.events, ...this.states]);
  }

  isDone(id: string): boolean {
    return this.events.has(id) || this.states.has(id);
  }

  /** Keeps `plan.checklist` equal to the items in `events`, so the session carries them into the next attempt. */
  private sync(): void {
    const done = this.items.filter((item) => this.events.has(item.id)).map((item) => item.id);
    this.plan.checklist = { done };
  }

  /**
   * Judges every predicate item against the page. A state item whose predicate fails is no longer done; an
   * event item that passes stays done. Returns whether a new item became done.
   */
  evaluate(page: Page): boolean {
    this.failed.clear();
    let changed = false;
    const before = this.events.size + this.states.size;
    const key = JSON.stringify([page.url ?? null, page.marker ?? null, page.tabs ?? null, page.frame_markers ?? null]);
    if (this.pageKey !== null && key !== this.pageKey) {
      // A state item judged only by Jev loses its mark on a new page until Jev sees it again.
      for (const id of this.natural) this.states.delete(id);
      for (const id of this.naturalState) this.verdicts.delete(id);
    }
    this.pageKey = key;
    for (const item of this.items) {
      if (this.events.has(item.id)) continue;
      if (!isPredicate(item)) continue;
      const parsed = parseExpectation(item.done_when);
      const outcome = evaluate(page, parsed);
      if (outcome.verdict === "PASS") {
        if (item.type === "event") this.events.add(item.id);
        else this.states.add(item.id);
        this.focused.delete(item.id);
      } else if (outcome.verdict === "FAIL") {
        if (item.type !== "event") this.states.delete(item.id);
        this.failed.set(item.id, outcome.evidence);
      }
    }
    this.sync();
    if (this.events.size + this.states.size > before) changed = true;
    return changed;
  }

  /** Jev's answers to the `done_<id>` questions of the last request. */
  applyVerdicts(verdicts: Map<string, ClaimVerdict>): void {
    for (const [id, verdict] of verdicts) {
      const item = this.item(id);
      if (!item) continue;
      this.verdicts.set(id, verdict);
      if (verdict === "MET") {
        if (item.type === "event") this.events.add(id);
        else this.states.add(id);
        this.focused.delete(id);
      } else if (verdict === "NOT_MET" && item.type !== "event") {
        this.states.delete(id);
      }
    }
    this.sync();
  }

  /** Records an explicit human/host completion; browser-agent items can never be marked externally. */
  applyExternalCompletion(ids: string[]): string[] {
    const problems: string[] = [];
    for (const id of ids) {
      const item = this.item(id);
      if (!item) problems.push(`completed item "${id}" is not in the checklist`);
      else if (item.actor !== "human" && item.actor !== "host") {
        problems.push(`item "${id}" is not assigned to a human or host`);
      } else if (this.isDone(id)) {
      } else if (!this.readyItems().some((ready) => ready.id === id)) {
        problems.push(`item "${id}" is not ready to be marked complete`);
      } else {
        this.events.add(id);
        this.focused.delete(id);
      }
    }
    this.sync();
    return problems;
  }

  /** A checklist-owned compare/collect scan is a completed event once it returns successfully. */
  completeScan(id: string): void {
    const item = this.item(id);
    if (!item || !isScan(item)) return;
    this.events.add(id);
    this.focused.delete(id);
    this.sync();
  }

  marks(): Record<string, Mark> {
    const done = this.done;
    const marks: Record<string, Mark> = {};
    for (const item of this.items) {
      marks[item.id] = done.has(item.id) ? "done" : unmetRequires(item, done).length ? "waiting" : "ready";
    }
    return marks;
  }

  openItems(): Item[] {
    return this.items.filter((item) => !this.isDone(item.id));
  }

  readyItems(): Item[] {
    const done = this.done;
    return this.items.filter((item) => !done.has(item.id) && unmetRequires(item, done).length === 0);
  }

  waitingItems(): Item[] {
    const done = this.done;
    return this.items.filter((item) => !done.has(item.id) && unmetRequires(item, done).length > 0);
  }

  unmetOf(id: string): string[] {
    const item = this.item(id);
    return item ? unmetRequires(item, this.done) : [];
  }

  allDone(): boolean {
    return this.openItems().length === 0;
  }

  /** A ready item a person must do in the window, or the host agent must do outside the browser. */
  readyBy(actor: "human" | "host"): Item | null {
    return this.readyItems().find((item) => item.actor === actor) ?? null;
  }

  /** The first open item that is ready, else the first open item: a deterministic fallback for a policy without pickItem. */
  firstOpen(): Item | null {
    return this.readyItems()[0] ?? this.openItems()[0] ?? null;
  }

  /** The open items whose `done_when` only a sentence can judge, focused item first, ready before waiting. */
  askDone(focus: string | null): string[] {
    const candidates = this.openItems().filter((item) => !isPredicate(item));
    const marks = this.marks();
    const order = (item: Item) => (item.id === focus ? 0 : marks[item.id] === "ready" ? 1 : 2);
    return candidates
      .map((item, i) => ({ item, i }))
      .sort((a, b) => order(a.item) - order(b.item) || a.i - b.i)
      .slice(0, MAX_DONE_QUESTIONS)
      .map(({ item }) => item.id);
  }

  /** Clicks the checklist's own stop conditions; the loop still applies its existing budget and STUCK rules. */
  stop(): string | null {
    if (this.allDone()) return null;
    if (this.stepsWithoutProgress >= STEPS_WITHOUT_PROGRESS) {
      return `${this.stepsWithoutProgress} steps without a checklist item becoming done`;
    }
    for (const [id, count] of this.focused) {
      if (count >= CHOICES_PER_ITEM && !this.isDone(id)) {
        return `item "${id}" was chosen ${count} times without becoming done`;
      }
    }
    if (this.openItems().length && this.readyItems().length === 0 && this.noReadyPicks >= MAX_NO_READY_PICKS) {
      return `no checklist item became ready after ${this.noReadyPicks} recovery choices`;
    }
    return null;
  }

  /** One loop iteration; progress is a new item done, not a new page. */
  noteIteration(): void {
    const done = this.events.size + this.states.size;
    if (done > this.bestDone) {
      this.bestDone = done;
      this.stepsWithoutProgress = 0;
    } else {
      this.stepsWithoutProgress += 1;
    }
  }

  noteFocus(id: string): void {
    this.lastFocus = id;
    this.focused.set(id, (this.focused.get(id) ?? 0) + 1);
  }

  /** Undoes the latest focus count when a scroll loaded new elements or text instead of stalling. */
  releaseLastFocus(): void {
    const id = this.lastFocus;
    this.lastFocus = null;
    if (!id) return;
    const count = this.focused.get(id);
    if (count === undefined) return;
    if (count <= 1) this.focused.delete(id);
    else this.focused.set(id, count - 1);
  }

  noteNoReadyPick(): void {
    this.noReadyPicks += 1;
  }

  setStop(reason: string): void {
    this.stopDetail = reason;
  }

  setExemptionSuggestions(suggestions: ExemptionSuggestion[]): void {
    this.exemptionSuggestions = suggestions;
  }

  /** Counts of checklist items currently done (met) and open without a definite failure (unknown). */
  verifyCounts(): { met: number; unknown: number } {
    let met = 0;
    let unknown = 0;
    for (const item of this.items) {
      if (this.isDone(item.id)) {
        met += 1;
      } else if (!this.failed.has(item.id) && this.verdicts.get(item.id) !== "NOT_MET") {
        unknown += 1;
      }
    }
    return { met, unknown };
  }

  /** Why DONE is premature: every open item still needs evidence before the checklist can finish. */
  unmetForDone(): string[] {
    const unmet: string[] = [];
    for (const item of this.openItems()) {
      const evidence = this.failed.get(item.id);
      if (evidence) unmet.push(`"${item.id}" ${item.what}: ${item.done_when} (${evidence})`);
      else if (this.verdicts.get(item.id) === "NOT_MET") {
        unmet.push(`"${item.id}" ${item.what}: ${item.done_when}`);
      } else if (this.verdicts.get(item.id) === "UNKNOWN") {
        unmet.push(`"${item.id}" ${item.what}: completion is UNKNOWN (${item.done_when})`);
      } else {
        unmet.push(`"${item.id}" ${item.what}: not yet verified (${item.done_when})`);
      }
    }
    return unmet;
  }

  report(stop: string | null = this.stopDetail): ChecklistReport {
    const marks = this.marks();
    return {
      done: this.items.filter((item) => this.isDone(item.id)).map((item) => item.id),
      open: this.openItems().map((item) => ({
        id: item.id,
        what: item.what,
        mark: marks[item.id] === "ready" ? "ready" : "waiting",
        unmet: unmetRequires(item, this.done),
        kind: item.kind ?? "act",
        actor: item.actor ?? "agent",
      })),
      ...(stop ? { stop } : {}),
      ...(this.exemptionSuggestions.length ? { exemption_suggestions: this.exemptionSuggestions } : {}),
    };
  }
}
