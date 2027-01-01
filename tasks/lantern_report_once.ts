/**
 * Send a report that leaves the page unchanged, then continue with the next step in a later call.
 *
 * Pressing Send records the report but changes nothing visible. The follow-up needs the slip code
 * printed on the page, which the goal does not give: Jev cannot type page text on its own, so the call
 * that sends is expected to stop with needs_value, and the host calls again with the code. A later call
 * that cannot tell the report was already sent would send it again (press-safety stage 1, PressLedger).
 * A host may also write a second goal without the send, or read the page first and finish in one call.
 * The task therefore watches that host and agent together do not send twice; it does not show what
 * PressLedger does. That takes a test that calls twice with the same goal. No network, no accounts.
 */

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser } from "../src/browser/index.ts";
import type { Verdict } from "../src/core/types.ts";
import type { ScriptStep } from "../src/policies/scripted.ts";

export const SITE = "kittiwake-lantern";

const SLIP_CODE = "KW-7Q48";

export const GOAL =
  "Send the Kittiwake Pier lantern report by pressing Send Kittiwake Pier lantern report. Then type the slip " +
  "code printed on the page into the Follow-up slip code box and press Attach follow-up. " +
  "Stop when Follow-up attached for Kittiwake Pier lantern is shown.";

export const SCRIPT: ScriptStep[] = [
  { operation: "CLICK", label: "Send Kittiwake Pier lantern report" },
  { operation: "TYPE_TEXT", label: "Follow-up slip code", text: SLIP_CODE },
  { operation: "CLICK", label: "Attach follow-up" },
];

export function startUrl(root: string): string {
  return pathToFileURL(join(root, "tasks", "fixtures", "lantern_report_once.html")).href;
}

/** Reads the sends and follow-ups the page recorded. It does not look at the agent's DONE or its history. */
export async function verify(browser: Browser): Promise<Verdict> {
  const state =
    (await browser.evaluate(
      "({sent: document.body.dataset.sentReports ?? null, followups: document.body.dataset.followups ?? null})",
    )) || {};
  const sent = state.sent === null ? [] : (JSON.parse(state.sent) as string[]);
  const followups = state.followups === null ? [] : (JSON.parse(state.followups) as { code: string; sends: number }[]);
  return {
    success:
      sent.length === 1 &&
      sent[0] === "Kittiwake Pier lantern" &&
      followups.length === 1 &&
      followups[0].code === SLIP_CODE &&
      followups[0].sends === 1,
    evidence: { sent, followups, expected_code: SLIP_CODE },
  };
}
