/**
 * What the host agent is asked to do with a closed run, so that what it taught can be shared through the repository:
 * after a success, propose the procedure and its cautions; after a failure, compare with what worked and propose the
 * cause and the countermeasure. wiz-browser only hands over the material. Nothing is written or applied here: the
 * user decides, approves, and commits. WIZ_BROWSER_REVIEW=0 leaves it out.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { distillFromHistory, distillFromLog } from "../storage/playbook/distill.ts";
import { playbooksFor } from "../storage/playbook.ts";
import { runsDir } from "../storage/runs.ts";
import type * as session from "../storage/session.ts";
import type { RunReview } from "./types-ops.ts";

/** How many of the newest run folders are searched for an earlier success on the same site. */
const RUNS_SEARCHED = 100;

const hostOf = (url: unknown): string | null => {
  try {
    const parsed = new URL(String(url));
    return parsed.protocol === "file:" ? parsed.pathname : parsed.host;
  } catch {
    return null;
  }
};

/** The newest run on this site that closed as done and was not refuted, as playbook steps. */
function earlierSuccess(url: string, ownLog: string): { source: string; steps: string[] } | null {
  let names: string[];
  try {
    names = readdirSync(runsDir(), { recursive: true }) as string[];
  } catch {
    return null;
  }
  const logs = names
    .filter((name) => name.endsWith(".jsonl"))
    .sort()
    .reverse()
    .slice(0, RUNS_SEARCHED);
  for (const name of logs) {
    const log = join(runsDir(), name);
    if (log === ownLog) continue;
    try {
      const events = readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const start = events.find((event) => event.type === "run_start");
      const end = events.findLast((event) => event.type === "run_end");
      if (hostOf(start?.url) !== hostOf(url) || end?.status !== "done" || end.verified === false) continue;
      const { steps } = distillFromLog({ id: "review", logPath: log }).spec;
      if (steps.length) return { source: log, steps };
    } catch {
      // Not a run log, or one that was cut short.
    }
  }
  return null;
}

export function reviewRun(state: session.State, status: string): RunReview | null {
  if (process.env.WIZ_BROWSER_REVIEW === "0" || status === "shutdown" || status === "closed_by_page") return null;
  const url = state.start_url;
  if (!url || !state.history?.length) return null;
  const tried = distillFromHistory({ id: "review", startUrl: url, history: state.history }).steps;
  if (!tried.length) return null;

  if (status === "done") {
    return {
      outcome: "success",
      tried,
      next: 'End your final answer with one sentence asking the user whether to keep this procedure for the team (name any caution worth keeping); skip the question only if the run did not reach the goal. If they agree: browser_playbook(action="save", id="<site>/<task>", from_log=<log>, spec={facts: [...]}) writes a draft; show it, then action="approve" after they agree. The user commits the file.',
    };
  }
  const approved = playbooksFor(url).find((pb) => pb.steps.length);
  const worked = approved ? { source: approved.path, steps: approved.steps } : earlierSuccess(url, state.log);
  return {
    outcome: "failure",
    tried,
    ...(worked ? { worked_before: worked } : {}),
    next: `${worked ? "Compare tried with worked_before" : "No earlier success is known; look at tried"} and state the cause and the countermeasure in one sentence (<= 140 chars, no secrets or personal data). End your final answer with that sentence and a question asking the user whether to keep it for the team. If they agree: browser_playbook(action="memory", url="${url.split("?")[0]}", lesson=<sentence>), then action="approve" with the same url and lesson. The user commits the file.`,
  };
}
