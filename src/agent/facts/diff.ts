/** Deterministic action signatures and observation-to-observation diffs (Layer 1). */

import type { Action, LastActionDiff, Page } from "../../core/types.ts";
import { samePage } from "../guards.ts";

/** Stable action signature used for failure memory, click-once tracking, and diffing. */
export function actionSig(action: { kind?: unknown; label?: unknown; id?: unknown }): string {
  return `${String(action.kind ?? "")}:${String(action.label ?? action.id ?? "")}`;
}

/** Computes what changed between two consecutive page observations, including newly revealed submenu items. */
export function computeLastActionDiff(prevPage: Page | null | undefined, nextPage: Page): LastActionDiff {
  if (!prevPage) {
    return {
      urlChanged: false,
      titleChanged: false,
      pageChanged: false,
      tabsDelta: 0,
      newlyAppearedSigs: [],
      disappearedSigs: [],
    };
  }
  const prevActions = ((prevPage.actions ?? []) as Action[]).filter((a) => a.kind !== "wait");
  const nextActions = ((nextPage.actions ?? []) as Action[]).filter((a) => a.kind !== "wait");
  const prevSigs = new Set(prevActions.map(actionSig));
  const nextSigs = new Set(nextActions.map(actionSig));

  const newlyAppearedSigs: string[] = [];
  for (const sig of nextSigs) {
    if (!prevSigs.has(sig)) newlyAppearedSigs.push(sig);
  }
  const disappearedSigs: string[] = [];
  for (const sig of prevSigs) {
    if (!nextSigs.has(sig)) disappearedSigs.push(sig);
  }

  return {
    urlChanged: String(prevPage.url ?? "") !== String(nextPage.url ?? ""),
    titleChanged: String(prevPage.title ?? "") !== String(nextPage.title ?? ""),
    pageChanged: !samePage(prevPage, nextPage),
    tabsDelta: Number(nextPage.tabs?.count ?? 1) - Number(prevPage.tabs?.count ?? 1),
    newlyAppearedSigs,
    disappearedSigs,
  };
}

const SIGS_SHOWN = 12;

/** The diff as the models see it: a long page changes hundreds of controls, which would not fit a request. */
export function shownDiff(diff: LastActionDiff): LastActionDiff {
  return {
    ...diff,
    newlyAppearedSigs: diff.newlyAppearedSigs.slice(0, SIGS_SHOWN),
    disappearedSigs: diff.disappearedSigs.slice(0, SIGS_SHOWN),
  };
}
