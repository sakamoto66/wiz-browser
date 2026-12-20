/** What the flow's boxes share: the running attempt, its parts, and the options of the run. */

import type { HistoryEntry, Item, Page } from "../../core/types.ts";
import type { SiteMemory } from "../../storage/memory.ts";
import type { Attempt } from "../attempt.ts";
import type { Checklist } from "../checklist.ts";
import type { DeadEnd } from "../dead-end.ts";
import type { Decline } from "../decline.ts";
import type { OnChange } from "../execute.ts";
import type { ReadOnly } from "../readonly.ts";
import type { NoEffectClicks } from "../repeat.ts";
import type { SelfVerify } from "../self-verify.ts";
import type { ValueGuard } from "../value-guard.ts";
import type { VisionFallback } from "../vision-fallback.ts";

export interface RunOptions {
  history?: HistoryEntry[];
  page?: Page | null;
  decisions?: number;
  onChange?: OnChange;
  onDecision?: (count: number) => void;
  memory?: SiteMemory;
  /** A read-only session: an action it refuses ends the attempt as READ_ONLY, before anything runs. */
  readOnly?: ReadOnly | null;
  screenshots?: boolean;
  /** Optional abort signal used to interrupt the agent loop cleanly on MCP shutdown. */
  signal?: AbortSignal;
  /**
   * Executes checklist-owned read-only scans such as compare/collect, never an arbitrary browser mutation.
   * `completed` is false when the scan stopped before the end of the list, so its best/collected
   * result covers only part of the list and must not mark the item done.
   */
  runChecklistAction?: (
    item: Item,
    page: Page,
  ) => Promise<{ page: Page; completed: boolean; stopped?: string; detail?: string }>;
}

/** What the steps of one attempt share. */
export interface Loop {
  run: Attempt;
  checklist: Checklist | null;
  selfVerify: SelfVerify;
  values: ValueGuard;
  decline: Decline;
  deadEnd: DeadEnd;
  noEffect: NoEffectClicks;
  vision: VisionFallback;
  options: RunOptions;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new Error("Session aborted by shutdown");
}
