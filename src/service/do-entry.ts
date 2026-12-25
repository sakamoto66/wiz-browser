/**
 * The head of a `browser_do` call: H1 and H2 read the request, W1 or A bring the session up to date, and NP decides
 * what the checklist of this call is.
 */

import { validateItems } from "../agent/checklist.ts";
import type { Hooks } from "../commands/context.ts";
import { fillParams, matchPlaybooks, type Playbook, type SiteProfile, siteForPlaybook } from "../storage/playbook.ts";
import type * as session from "../storage/session.ts";
import type { PlanDecision } from "./do-next-action.ts";
import {
  applyExternalChecklistCompletions,
  applyItemEdits,
  applySessionUpdates,
  openNewSession,
  playbookItems,
  recordHostLesson,
} from "./do-session.ts";
import { loadCheckedPlaybook } from "./runtime.ts";
import type { DoInput } from "./types.ts";

export type Prepared = PlanDecision;

function resolvePlaybookContext(input: DoInput, hasSession: boolean) {
  let matchedPb: Playbook | null = null;
  let matchedSite: SiteProfile | null = null;
  let domainFacts: string[] = [];
  let allowedDomains: string[] = [];
  let viewport: string | undefined;
  if (input.playbook) {
    matchedPb = loadCheckedPlaybook(input.playbook, {
      allowDraft: input.allow_draft,
      draftMessage: 'Playbook "{id}" is still draft. Approve it first or pass allow_draft=true for a trial.',
    });
    const parentSite = siteForPlaybook(matchedPb);
    if (parentSite && (parentSite.status === "approved" || input.allow_draft)) {
      matchedSite = parentSite;
    }
    domainFacts = [...new Set([...(matchedSite?.facts ?? []), ...matchedPb.facts])];
    allowedDomains = [...new Set([...(matchedSite?.allowed_domains ?? []), ...matchedPb.allowed_domains])];
    viewport = matchedPb.viewport ?? matchedSite?.viewport;
  } else if (!hasSession) {
    const auto = matchPlaybooks(input.url, input.goal, process.cwd(), input.params ?? {});
    matchedPb = auto.matched;
    matchedSite = auto.matchedSite;
    domainFacts = auto.domainFacts;
    allowedDomains = auto.allowedDomains;
    viewport = auto.matched?.viewport ?? auto.viewport;
  }
  return { matchedPb, matchedSite, domainFacts, allowedDomains, viewport };
}

/** The checklist this call carries, with its delta edits applied and validated. */
function readChecklistInput(input: DoInput, state: session.State | null) {
  const rawItems = input.checklist;
  const rawEdits = input.checklist_edits;
  // Delta edits merge onto the checklist this call carries, else the session checklist.
  const editedItems = rawEdits ? applyItemEdits(rawItems ?? state?.plan.items ?? [], rawEdits) : rawItems;
  const effectiveInput = editedItems ? { ...input, checklist: editedItems } : input;
  const itemProblems = effectiveInput.checklist?.length ? validateItems(effectiveInput.checklist) : [];
  const invalidItems = itemProblems.length ? itemProblems.join("; ") : null;
  // A rejected checklist is sent back to the host agent with the page, not thrown away.
  const safeInput = invalidItems ? { ...effectiveInput, checklist: undefined } : effectiveInput;
  const emptiedByEdits = Boolean(rawEdits && editedItems !== rawItems && editedItems?.length === 0);
  return { effectiveInput, safeInput, invalidItems, emptiedByEdits };
}

/** W1: the first call of a session opens it on the start page, with the plan the input or the playbook gives. */
async function openFirstCall(
  sid: string,
  { input, safeInput, context }: Request,
  hooks: Hooks,
  signal: AbortSignal,
): Promise<session.State> {
  const { matchedPb, matchedSite, domainFacts, allowedDomains, viewport } = context;
  const state = await openNewSession(
    sid,
    safeInput,
    hooks,
    matchedPb,
    matchedSite,
    domainFacts,
    allowedDomains,
    viewport,
    signal,
  );
  if (input.completed_items?.length || input.human_done) applyExternalChecklistCompletions(state, input);
  recordHostLesson(state, input);
  return state;
}

/** A: a later call keeps the open page and updates the session's plan with what the host sent. */
function updateFromHost(state: session.State, safeInput: DoInput): session.State {
  applySessionUpdates(state, safeInput);
  return state;
}

/** What this call asks for: the checklist with its edits applied, and the playbook it runs under. */
function readRequest(input: DoInput, loaded: session.State | null) {
  const checklist = readChecklistInput(input, loaded);
  const context = resolvePlaybookContext(checklist.effectiveInput, Boolean(loaded));
  return { ...checklist, input, isNewSession: !loaded, context };
}

type Request = ReturnType<typeof readRequest>;

/** NP, the first half: what the checklist of this call is, and whether it needs the host agent to write one. */
function decidePlan(
  state: session.State,
  { input, isNewSession, context, invalidItems, emptiedByEdits }: Request,
): PlanDecision {
  // Exempting every item leaves an empty checklist, which pauses for a new plan below.
  if (emptiedByEdits) state.plan.items = [];
  // The first MCP call on a new session always pauses at needs_plan after opening the page
  // (H1 goal/url -> open -> needs_plan -> host writes checklist -> evaluate). A checklist sent on
  // that first call is dropped; the host resends it on the next call after seeing the page
  // evidence. An approved playbook's steps go to the host as suggested_items, not straight to Jev.
  const forcedPlan = Boolean(input.via_mcp && isNewSession);
  if (forcedPlan) {
    // The playbook's own steps: state.plan.items may be the checklist the host sent with this call.
    const steps = context.matchedPb?.steps ?? [];
    if (steps.length) state.playbook_items = playbookItems(steps.map((step) => fillParams(step, input.params ?? {})));
    state.plan.items = [];
    state.plan.checklist = { done: [] };
  }
  // Any active session without a checklist must pause for the host to write one.
  const needsPlan = Boolean(invalidItems) || forcedPlan || !state.plan.items?.length;
  return { state, needsPlan, forcedPlan, invalidItems };
}

/** H1: the first call of a session opens the page, then decides whether the host agent writes the checklist. */
export async function firstCall(sid: string, input: DoInput, hooks: Hooks, signal: AbortSignal): Promise<Prepared> {
  const request = readRequest(input, null);
  const state = await openFirstCall(sid, request, hooks, signal); // W1
  return decidePlan(state, request); // NP
}

/** H2: a later call, whether it writes the checklist after `needs_plan` or edits it after a stop, updates the open session. */
export function laterCall(loaded: session.State, input: DoInput): Prepared {
  const request = readRequest(input, loaded);
  const state = updateFromHost(loaded, request.safeInput); // A
  return decidePlan(state, request); // NP
}
