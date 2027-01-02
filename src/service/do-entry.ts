/**
 * Entry preparation for a `browser_do` call: opens a new session on the first call (with matched
 * Playbook/SiteProfile facts, playbook steps as notes, and optional checks) or updates an open session in place.
 * Never pauses for `needs_plan`.
 */

import { CliExit, type Hooks } from "../commands/context.ts";
import {
  matchPlaybooks,
  type Playbook,
  resolvePlaybookUrl,
  type SiteProfile,
  siteForPlaybook,
  validatePlaybookId,
} from "../storage/playbook.ts";
import type * as session from "../storage/session.ts";
import { applyCorrectedValues, assertLaterCallArgs } from "./do-later.ts";
import { retireValues } from "./do-log.ts";
import { openNewSession } from "./do-session.ts";
import { applySessionUpdates, recordHostLesson } from "./do-updates.ts";
import { loadCheckedPlaybook } from "./runtime.ts";
import type { DoInput } from "./types.ts";

function resolvePlaybookContext(input: DoInput, hasSession: boolean) {
  let matchedPb: Playbook | null = null;
  let suggestedPlaybook: string | null = null;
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
    // v2.4 safety: auto-apply approved Site Profile knowledge, but never auto-execute an unrequested Playbook.
    suggestedPlaybook = auto.matched?.id ?? null;
    matchedSite = auto.matchedSite;
    domainFacts = auto.domainFacts;
    allowedDomains = auto.allowedDomains;
    viewport = auto.matchedSite?.viewport ?? auto.viewport;
  }
  return { matchedPb, suggestedPlaybook, matchedSite, domainFacts, allowedDomains, viewport };
}

/** First call on a session: open the browser, inject matched facts/steps/checks, and proceed directly to execution. */
export async function firstCall(
  sid: string,
  input: DoInput,
  hooks: Hooks,
  signal: AbortSignal,
): Promise<session.State> {
  const { matchedPb, suggestedPlaybook, matchedSite, domainFacts, allowedDomains, viewport } = resolvePlaybookContext(
    input,
    false,
  );
  const state = await openNewSession(
    sid,
    input,
    hooks,
    matchedPb,
    matchedSite,
    domainFacts,
    allowedDomains,
    viewport,
    signal,
  );
  if (suggestedPlaybook) state.suggested_playbook = suggestedPlaybook;
  recordHostLesson(state, input);
  return state;
}

/** Continuation call: keep the open session and update values, files, goal, note, restart, human_done, or checks. */
export function laterCall(loaded: session.State, input: DoInput): session.State {
  if (loaded.plan && ("items" in loaded.plan || "checklist" in loaded.plan)) {
    throw new CliExit(
      'This session was opened by an older wiz-browser version (checklist format). Close it with `browser_session(action: "close")` and start a new session.',
    );
  }
  const plan = loaded.plan;
  const ledgerUncertain = (
    (plan?.press_ledger?.entries ?? []) as { attempt?: number; state?: string; step?: number }[]
  ).some(
    (e) =>
      e.attempt === (plan?.attempt ?? 1) &&
      (e.state === "unknown" || e.state === "pending") &&
      // A playbook step the cursor has passed will not be pressed again; its trace already records it.
      !(e.step !== undefined && e.step < (plan?.step_cursor ?? 0)),
  );
  if (
    !input.restart &&
    ((plan?.uncertain_attempt !== undefined && plan.uncertain_attempt === (plan.attempt ?? 1)) || ledgerUncertain)
  ) {
    throw new CliExit(
      'The last change may or may not have happened (`uncertain`), and going on could make it twice. Check in the page or the service whether it went through, then close with `browser_session(action: "close", status: "abandoned")`. Pass `restart: true` only when it did not happen or repeating it is safe.',
    );
  }
  if (input.playbook) {
    const requested = validatePlaybookId(input.playbook);
    if (loaded.playbook !== requested) {
      throw new CliExit(
        loaded.playbook
          ? `Cannot switch playbook from "${loaded.playbook}" to "${requested}" on an existing session. Close this session and start a new session with playbook: "${requested}".`
          : `Cannot attach playbook "${requested}" to an existing session. Close this session and start a new session with playbook: "${requested}".`,
      );
    }
    resolvePlaybookContext(input, true);
  }
  // Refuse arguments the open session cannot take (changed same_only values, a foreign state
  // version, a rewritten playbook goal/params field) before anything is applied or touched.
  assertLaterCallArgs(loaded, input);
  // Values and params about to be replaced stay registered for the rest of the session.
  if (input.values || input.files) {
    const held = [...(loaded.plan?.values ?? []), ...(loaded.plan?.files ?? [])];
    retireValues(loaded, held, loaded.first_call_args?.params);
  }
  applyCorrectedValues(loaded, input);
  applySessionUpdates(loaded, input);
  return loaded;
}

/** The page this call opens before the loop: on a restart the `url` given with it or else the start page, or a new `url`. */
export function targetUrlFor(input: DoInput, state: session.State): string | null {
  const rawTargetUrl = input.restart
    ? input.url || state.start_url
    : input.url && input.url !== state.page?.url
      ? input.url
      : null;
  return rawTargetUrl && !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(rawTargetUrl)
    ? resolvePlaybookUrl(rawTargetUrl, process.cwd(), { mustExist: true })
    : rawTargetUrl;
}
