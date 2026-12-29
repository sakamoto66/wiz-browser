/** Deterministic detection of unset <select> controls whose target option is explicitly named in the goal. */

import type { Action, PendingSelectFact } from "../../core/types.ts";
import { actionSig } from "./diff.ts";

const IGNORED_SELECT_FIELD_RE = /\b(sort\s*by|limiter|per\s*page|show|display|page\s*size)\b/i;
const PLACEHOLDER_OPT_RE = /^(?:select|choose|pick|all|any|none|default|--|—)/i;
const GENERIC_SELECT_OPTIONS = new Set([
  "yes",
  "no",
  "all",
  "none",
  "other",
  "default",
  "search",
  "edit",
  "view",
  "add",
  "new",
  "open",
  "close",
  "save",
  "submit",
  "cancel",
  "home",
  "page",
  "list",
  "grid",
  "name",
  "date",
  "time",
  "price",
  "status",
  "type",
  "item",
  "user",
  "order",
  "group",
  "active",
  "enabled",
  "disabled",
]);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesWholePhrase(goal: string, phrase: string): boolean {
  const clean = phrase.trim();
  if (clean.length < 3) return false;
  return new RegExp(`(?<![a-z0-9])${escapeRegExp(clean)}(?![a-z0-9])`, "i").test(goal);
}

function fieldMentionsGoal(fieldLabel: string, goal: string): boolean {
  const tokens = fieldLabel
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !["the", "for", "and", "select", "choose"].includes(w));
  return tokens.some((token) => matchesWholePhrase(goal, token));
}

function replacedFromInGoal(goal: string, currentValue: string): boolean {
  const clean = currentValue.trim();
  if (!clean) return false;
  return new RegExp(`\\bfrom\\s+${escapeRegExp(clean)}(?![a-z0-9])`, "i").test(goal);
}

/**
 * Finds `<select>` controls where an unselected option is explicitly named in `goal`,
 * while `current_value` is not already a goal-requested option.
 */
export function extractPendingSelects(
  goal: string,
  actions: Action[],
  activeDialog: boolean,
): PendingSelectFact[] | undefined {
  const groups = new Map<string, { field: string; currentValue: string; items: { opt: string; sig: string }[] }>();
  for (const action of actions) {
    if (action.kind !== "select" || action.deselect) continue;
    const label = String(action.label ?? "");
    const parts = label.split(" → ");
    if (parts.length < 2) continue;
    const field = parts.slice(0, -1).join(" → ").trim();
    const opt = (parts.at(-1) ?? "").trim();
    if (!field || !opt || IGNORED_SELECT_FIELD_RE.test(field)) continue;
    const key = `${String(action.node ?? "")}|${field}`;
    let group = groups.get(key);
    if (!group) {
      group = { field, currentValue: String(action.current_value ?? "").trim(), items: [] };
      groups.set(key, group);
    }
    group.items.push({ opt, sig: actionSig(action) });
  }

  const out: PendingSelectFact[] = [];
  for (const group of groups.values()) {
    const fieldMatches = activeDialog || fieldMentionsGoal(group.field, goal);
    const curLower = group.currentValue.toLowerCase();
    // Already set to a goal-mentioned option (unless goal explicitly says "from <current_value>").
    if (
      curLower &&
      matchesWholePhrase(goal, group.currentValue) &&
      !PLACEHOLDER_OPT_RE.test(group.currentValue) &&
      !replacedFromInGoal(goal, group.currentValue)
    ) {
      continue;
    }

    const matched: { opt: string; sig: string }[] = [];
    for (const item of group.items) {
      const optLower = item.opt.toLowerCase();
      if (optLower === curLower || PLACEHOLDER_OPT_RE.test(item.opt)) continue;
      if (!matchesWholePhrase(goal, item.opt)) continue;
      if (GENERIC_SELECT_OPTIONS.has(optLower) && !fieldMatches) continue;
      matched.push(item);
    }
    if (matched.length === 0) continue;
    out.push({
      field: group.field,
      currentValue: group.currentValue,
      options: matched.map((m) => m.opt),
      sigs: matched.map((m) => m.sig),
    });
  }
  return out.length > 0 ? out : undefined;
}
