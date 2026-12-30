/**
 * Codex's PreToolUse hook for a guarded run: `node guard.ts RULES.json`, with the tool call on stdin
 * (`{ tool_name, tool_input, cwd, ... }`). Exit 2 with a reason on stderr blocks the call; exit 0 lets codex go on. A
 * hook that fails is let through by codex, so any failure here blocks the call instead.
 */

import { readFileSync } from "node:fs";
import { blocked, type DenyRules, REASON } from "../rules.ts";

try {
  const rules = JSON.parse(readFileSync(process.argv[2], "utf8")) as DenyRules;
  const call = JSON.parse(readFileSync(0, "utf8"));
  if (blocked(rules, call.tool_input, call.cwd ?? process.cwd(), call.tool_name)) {
    process.stderr.write(`${REASON}\n`);
    process.exit(2);
  }
} catch (error) {
  process.stderr.write(`The guard could not run: ${error instanceof Error ? error.message : error}\n`);
  process.exit(2);
}
