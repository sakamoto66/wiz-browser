#!/usr/bin/env node
// Summarize wiz-browser run logs for one playbook (or one site), oldest first.
//
// Usage: node runs.mjs <playbook-id | host> [--last N]
//
// - A run made before the playbook existed has no playbook id in its log, so pass the
//   host (e.g. example.com) to find the runs that used browser_act by hand.
// - URL query values are redacted in the logs. Take real URLs from the tool responses.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const USAGE = "usage: node runs.mjs <playbook-id | host> [--last N]";
const args = process.argv.slice(2);
let last = 5;
const flag = args.indexOf("--last");
if (flag >= 0) last = Number(args.splice(flag, 2)[1]);
if (args.length !== 1 || !Number.isInteger(last) || last < 1) {
  console.error(USAGE);
  process.exit(1);
}
const key = args[0];
const runsDir = join(process.env.WIZ_BROWSER_HOME || join(homedir(), ".wiz-browser"), "runs");

function load(path) {
  const events = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      console.error(`skipped a broken line in ${path}`);
    }
  }
  return events;
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function pathOf(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

function matches(event) {
  if (event.playbook === key) return true;
  const host = hostOf(event.url);
  return host === key || host.endsWith(`.${key}`);
}

const files = existsSync(runsDir)
  ? readdirSync(runsDir, { withFileTypes: true })
      .filter((dir) => dir.isDirectory())
      .flatMap((dir) =>
        readdirSync(join(runsDir, dir.name))
          .filter((name) => name.endsWith(".jsonl"))
          .map((name) => join(runsDir, dir.name, name)),
      )
      .sort()
  : [];
const found = files.map((path) => ({ path, events: load(path) })).filter((run) => run.events.some(matches));
if (found.length === 0) {
  console.error(`no run in ${runsDir} matches ${key} (logs are removed after 30 days)`);
  process.exit(1);
}

for (const { path, events } of found.slice(-last)) {
  const start = events.find((e) => e.type === "run_start") ?? {};
  const end = events.findLast((e) => e.type === "run_end") ?? {};
  const steps = events.filter((e) => e.type === "step");
  const hostSteps = steps.filter((e) => e.decided_by === "host");
  const calls = events.filter((e) => e.type === "call");
  const inputs = events.filter((e) => e.type === "host_input");
  const playbook = start.playbook ?? inputs.find((e) => e.playbook)?.playbook ?? "-";
  const tokens = calls.reduce((sum, e) => sum + (e.input_tokens ?? 0), 0);
  console.log(`\n== ${path}`);
  console.log(
    `playbook=${playbook} status=${end.status ?? "open"} browser_do=${inputs.length}` +
      ` browser_act=${hostSteps.length} jev_steps=${steps.length - hostSteps.length}` +
      ` jev_calls=${calls.length} jev_input_tokens=${tokens}`,
  );
  for (const e of events) {
    if (e.type === "step" && e.decided_by === "host") {
      console.log(
        `  act   ${e.operation} ${JSON.stringify(e.action)} value=${JSON.stringify(e.value ?? null)}` +
          ` on ${pathOf(e.url)} changed=${e.page_changed ?? null}`,
      );
    } else if (e.type === "host_reply" && !["GOAL_REPORTED", "NEEDS_PLAN"].includes(e.outcome)) {
      console.log(`  stop  ${e.outcome}: ${String(e.detail ?? "").slice(0, 200)}`);
    } else if (e.type === "host_input" && (e.checklist_edits || e.note)) {
      const fix = { checklist_edits: e.checklist_edits, note: e.note };
      console.log(`  replan ${JSON.stringify(fix).slice(0, 300)}`);
    }
  }
}
