/**
 * `--arms`: the same research task, host and browser, with only the browser tool changed. `wiz` is wiz-browser's MCP
 * server; `chrome` is Claude Code's own Claude in Chrome (`--chrome`). Both act on one dedicated Chrome that is already
 * running with a CDP port and the Claude in Chrome extension. Claude host and research tasks only, one run at a time.
 */

import { join } from "node:path";
import { loadTask } from "../tasks.ts";
import { researchStartUrl } from "../wiz-browser.ts";
import { jsonLines, list } from "./shared.ts";
import type { ArmRun, Job, Json } from "./types.ts";

export const ARMS = ["wiz", "chrome"] as const;
export type ArmName = (typeof ARMS)[number];
export const DEFAULT_CDP = "http://127.0.0.1:9333";

/** Jev's list price per input token in USD (output is free). Taken from third-party articles in 2026-12. */
const JEV_USD_PER_INPUT_TOKEN = 0.042 / 1_000_000;
/** Claude in Chrome's tool that runs JavaScript in the page; runs that used it are counted apart. */
const PAGE_SCRIPT_TOOL = /javascript_tool$/;

/**
 * The CLI the Claude adapter starts instead of its own: the same `claude` for every arm. The adapter's `--tools` is
 * replaced, so that no built-in tool can read the task's expected answers.
 */
const wrapper = (arm: ArmName) => `#!/bin/bash
[ "$1" = auth ] && exec claude "$@"
args=(); skip=
for a in "$@"; do
  if [ -n "$skip" ]; then [[ $a == -* ]] || continue; skip=; fi
  [ "$a" = --tools ] && { skip=1; continue; }
  [[ $a == --tools=* ]] && continue
  args+=("$a")
done
exec claude "\${args[@]}" --tools ToolSearch${arm === "chrome" ? " --chrome" : ""}
`;

/** What one run of an arm changes in how its host is started. The task's GOAL and start URL are all it is told. */
export async function armRun(arm: ArmName, job: Job, base: string): Promise<ArmRun> {
  const task = await loadTask(job.task);
  // A task's page is on the research web server, or on a site of its own.
  const url = researchStartUrl(task.startUrl(process.cwd()), process.cwd(), base);
  return {
    name: arm,
    mcp: arm === "wiz",
    files: [{ path: "bin/claude-arm", text: wrapper(arm), executable: true }],
    env: (dir) => ({
      CLAUDE_CODE_EXECUTABLE: join(dir, "bin", "claude-arm"),
      // The account's connectors would add tools that no arm is about.
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    }),
    origin: new URL(url).origin,
    prompt: () =>
      `Use the browser tools. ${task.GOAL} Start page: ${url} ` +
      "Open it in a new tab and leave that tab open when you are done. I cannot answer questions or sign in while you work.",
  };
}

/** The host's cost as it last reported it, its tool calls, and how many of them ran JavaScript in the page. */
function readHostLog(file: string | null): { cost: number | null; tools: number; scripts: number } {
  let cost: number | null = null;
  const tools = new Map<string, string>();
  for (const line of (file ? jsonLines(file) : []) as Json[]) {
    const update = line?.params?.update;
    if (update?.sessionUpdate === "usage_update" && update.cost?.currency === "USD") cost = update.cost.amount;
    if (update?.sessionUpdate !== "tool_call") continue;
    tools.set(update.toolCallId, update._meta?.claudeCode?.toolName ?? update.title ?? "");
  }
  return { cost, tools: tools.size, scripts: [...tools.values()].filter((one) => PAGE_SCRIPT_TOOL.test(one)).length };
}

/** The input tokens of every Jev call in a run's session logs. */
function jevInputTokens(home: string): number {
  let total = 0;
  for (const stamp of list(join(home, "runs"))) {
    const dir = join(home, "runs", stamp);
    for (const file of list(dir).filter((name) => name.endsWith(".jsonl"))) {
      for (const line of jsonLines(join(dir, file)) as Json[]) {
        if (line?.type === "call" && line.provider === "typesafe") total += line.input_tokens ?? 0;
      }
    }
  }
  return total;
}

/** What a row of an arm records beyond a normal run's. */
export function armMetrics(home: string, acpxLog: string | null): Json {
  const host = readHostLog(acpxLog);
  const jevTokens = jevInputTokens(home);
  const jevCost = jevTokens * JEV_USD_PER_INPUT_TOKEN;
  return {
    tool_calls: host.tools,
    page_script_calls: host.scripts,
    host_cost_usd: host.cost,
    jev_input_tokens: jevTokens,
    jev_cost_usd: jevCost,
    cost_usd: host.cost === null ? null : host.cost + jevCost,
  };
}

const usd = (value: number) => `$${value.toFixed(4)}`;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** One line per arm: cost first, then success, then time. Failed runs count in the cost. */
export function armLines(rows: Json[]): string[] {
  return ARMS.flatMap((arm) => {
    const runs = rows.filter((row) => row.arm === arm);
    if (runs.length === 0) return [];
    const ok = runs.filter((row) => row.verified === true).length;
    const priced = runs.filter((row) => typeof row.cost_usd === "number");
    const cost = priced.reduce((sum, row) => sum + row.cost_usd, 0);
    // A total with runs missing from it would make the arm look cheaper than it was.
    const complete = priced.length === runs.length;
    const scripted = runs.filter((row) => row.page_script_calls > 0);
    const scriptedOk = scripted.filter((row) => row.verified === true).length;
    return [
      `ARM ${arm} cost=${complete ? usd(cost) : `n/a (${runs.length - priced.length} run(s) without cost)`} ` +
        `cost_per_ok=${complete && ok > 0 ? usd(cost / ok) : "n/a"} ok=${ok}/${runs.length} ` +
        `median_s=${(median(runs.map((row) => row.duration_ms)) / 1000).toFixed(1)} ` +
        `page_script_runs=${scripted.length} (ok=${scriptedOk})`,
    ];
  });
}
