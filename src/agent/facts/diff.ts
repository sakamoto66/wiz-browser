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

const normalizeWhitespace = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Returns a concise 1-line summary of newly added off-viewport DOM lines after an in-place AJAX update. */
export function addedOffscreenText(prevPage: Page | null | undefined, nextPage: Page): string | null {
  if (!prevPage) return null;
  if (String(prevPage.url ?? "") !== String(nextPage.url ?? "")) return null;
  if (!prevPage.doc_text_sig || !nextPage.doc_text_sig || prevPage.doc_text_sig === nextPage.doc_text_sig) return null;
  const prevLines = Array.isArray(prevPage.doc_lines) ? (prevPage.doc_lines as string[]) : null;
  const nextLines = Array.isArray(nextPage.doc_lines) ? (nextPage.doc_lines as string[]) : null;
  if (!prevLines || !nextLines) return null;
  const prevSet = new Set(prevLines);
  const visibleNow = normalizeWhitespace(String(nextPage.text ?? ""));
  const added = nextLines
    .filter((l) => {
      if (!l || prevSet.has(l)) return false;
      const norm = normalizeWhitespace(l);
      return Boolean(norm) && !visibleNow.includes(norm);
    })
    .slice(0, 2);
  if (!added.length) return null;
  return `Added off-viewport text: ${added.join(" | ").slice(0, 140)}`;
}

/** The diff as the models see it: a long page changes hundreds of controls, which would not fit a request. */
export function shownDiff(diff: LastActionDiff): LastActionDiff {
  return {
    ...diff,
    newlyAppearedSigs: diff.newlyAppearedSigs.slice(0, SIGS_SHOWN),
    disappearedSigs: diff.disappearedSigs.slice(0, SIGS_SHOWN),
  };
}
