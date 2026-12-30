/**
 * Antigravity's PreToolUse hook for a guarded run: `node guard.ts RULES.json`, with the tool call on stdin. agy runs it
 * from the run's `.agents/hooks.json`, with that folder as its working directory. A hook that fails is let through by
 * agy, so any failure here denies the call instead.
 */

import { readFileSync } from "node:fs";
import { blocked, type DenyRules, REASON } from "../rules.ts";

function decide(): Record<string, string> {
  try {
    const rules = JSON.parse(readFileSync(process.argv[2], "utf8")) as DenyRules;
    const call = JSON.parse(readFileSync(0, "utf8"));
    // An empty answer would deny the call. "ask" leaves a call that is not denied to agy's own permissions.
    return blocked(rules, call.toolCall?.args, call.cwd ?? process.cwd(), call.toolCall?.name)
      ? { decision: "deny", reason: REASON }
      : { decision: "ask" };
  } catch (error) {
    return { decision: "deny", reason: `The guard could not run: ${error instanceof Error ? error.message : error}` };
  }
}

process.stdout.write(JSON.stringify(decide()));
