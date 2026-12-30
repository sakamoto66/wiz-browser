/**
 * Pi has no per-path permission settings. This extension gives a guarded run the same guard the other hosts get: it
 * blocks the tool calls that touch the answer files or another run's records. The run loads it with `-e` and names the
 * rules file in WIZ_BROWSER_GUARD (see guard.ts). Without readable rules it blocks every call.
 */

import { readFileSync } from "node:fs";
import { blocked, type DenyRules, REASON } from "../rules.ts";

interface ToolCallEvent {
  toolName: string;
  input: unknown;
}

interface PiApi {
  on(event: "tool_call", handler: (event: ToolCallEvent) => { block: true; reason: string } | undefined): void;
}

export default function (pi: PiApi) {
  let rules: DenyRules | null = null;
  let failure = "";
  try {
    rules = JSON.parse(readFileSync(process.env.WIZ_BROWSER_GUARD ?? "", "utf8")) as DenyRules;
  } catch (error) {
    failure = `The guard could not read its rules: ${error instanceof Error ? error.message : error}`;
  }
  pi.on("tool_call", (event) => {
    try {
      if (rules && !blocked(rules, event.input, process.cwd(), event.toolName)) return undefined;
      return { block: true, reason: rules ? REASON : failure };
    } catch (error) {
      return { block: true, reason: `The guard could not run: ${error instanceof Error ? error.message : error}` };
    }
  });
}
