/** Committed presses as reported to the host, redacted (press-safety section 4). */

import type { PressEntry, PressSummary } from "../core/types.ts";
import type * as session from "../storage/session.ts";
import { redactorForState } from "./do-log.ts";
import type { DoResult } from "./types.ts";

/** Committed presses in a session state (a live plan's ledger, or a kept session's top-level one). */
export function pressSummaryFor(state: session.State): PressSummary[] {
  const data = state.plan?.press_ledger ?? state.press_ledger;
  if (!data?.entries?.length) return [];
  const redactor = redactorForState(state);
  return (data.entries as PressEntry[])
    .filter((e) => e.effect === "commit" && e.state !== "not_sent")
    .map((e) => ({
      seq: e.seq ?? 0,
      label: redactor.label(String(e.ref?.label ?? "")),
      url: redactor.url(String(e.url ?? "")),
      scope: redactor.text(String(e.ref?.scope ?? "")),
      state: String(e.state ?? ""),
      changed: e.changed ?? null,
    }));
}

/** A kept session carries only its press ledger: no operation continues on it (section 4). */
export function keptSessionResult(sid: string, state: session.State): DoResult {
  const presses = pressSummaryFor(state);
  const uncertain = presses.some((p) => p.state === "unknown" || p.state === "pending");
  return {
    status: uncertain ? "uncertain" : "escalate",
    session: sid,
    url: "",
    title: "",
    attempt: 1,
    actions: [],
    ...(presses.length ? { presses } : {}),
    needs: {
      why: uncertain
        ? 'This session was kept after a press whose result is unknown. Check whether it went through, then close it with browser_session(action: "close").'
        : 'This session was kept after committed presses. Check them, then close it with browser_session(action: "close").',
    },
  };
}
