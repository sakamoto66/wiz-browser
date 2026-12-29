/**
 * Runs research tasks (tasks/ or WebArena-Verified), each in a new host session started with `acpx exec` (claude,
 * codex, agy, opencode or pi), and appends one line per run to DIR/results.jsonl. Not shipped. Run from the repository
 * root: `node research/batch.ts [--tasks A,B,webarena/0] [--webarena 0,11] (give one or both) [--model MODEL] --out DIR
 * [--agent claude|codex|agy|opencode|pi] [--repeat N] [--parallel N | --max-parallel N] [--serial A,B,webarena/0]
 * [--reset-serial] [--full] [--eval-every N] [--max-ng N] [--memory cold|warmup | --memory-from DIR]
 * [--playbooks on|off] [--shared-browser] [--arms wiz,chrome [--cdp URL]] [--remote claude-cloud [--workers N]]`
 * A --tasks entry without a slash is a tasks/ name (verified by its verify()); webarena/ID is a WebArena-Verified task
 * (verified by its eval). Both return the same verify() verdict — ok, ng or pending. --webarena ID is the same as
 * --tasks webarena/ID, so both kinds can run in one batch and tally together. Adding another verifier means adding a
 * file under research/batch/tasks/ and its line in the source table.
 * Every host is started the same way (research/batch/acpx.ts): `npx acpx@ACPX_VERSION --approve-all --format json
 * --timeout 1200 --cwd RUNDIR [--model M] [--agent COMMAND | NAME] exec PROMPT`, with acpx pinned to an exact version
 * and the Claude adapter too. RUNDIR is a copy of the checkout made for the run; Claude Code reads its skills, settings
 * and deny rules from there. The child gets a named part of the environment (with any `*_API_KEY`): how the host signs in is left to its
 * tool. acpx's JSON output is kept, without the account line, in DIR/acpx/TASK-N.ndjson.
 * Each line holds acpx's version, the adapter and how the host was started, acpx's exit code (3 is its time limit), the
 * turn's stop reason, the usage acpx reports (null when none), and `isolation`: what the run did and did not keep from
 * the user's setup. A host that asks a question stops its turn: a run with no run_end whose last words are a question
 * is `needs_input`, which is not a success. The verdict is the run's verify(), never the host's word.
 * When --agent is omitted, it is detected from the caller (Antigravity -> agy, Claude Code -> claude, OpenCode -> opencode,
 * Pi -> pi, else claude). When --model is omitted, claude and agy use their default model; opencode uses the model its
 * caller's session has selected when the batch starts (from /api/session/{OPENCODE_SESSION_ID}). Opencode without a
 * caller session, codex and pi pass no model unless one is named.
 * --serial names the tasks that run one at a time after all the others (those that change data a site shares).
 * The batches of the machine run one at a time, in the order they started (research/batch/registry.ts); a batch runs --parallel at a time (default MAX_RUNNING, bounded by physical cores and memory). The dashboard's table (research/progress.ts) is printed after each
 * run; `node research/progress.ts` shows it live from another terminal.
 * --eval-every N (default 10, 0 = only at the end) verifies the runs made so far every N runs (WebArena's eval runs
 * then; tasks/ runs verify as they end) and prints an EVAL line. --max-ng N (off unless given) starts no more runs once N runs of
 * this batch are NG; the runs under way finish, then the usual report.
 * --remote claude-cloud [--workers N] deals WebArena runs across Claude Code cloud sessions (research/batch/remote/),
 * where each worker runs this batch locally via worker.sh and uploads its results back to be merged into DIR.
 * It stops on uncommitted files, and when DIR/results.jsonl or the next run is not on the commit it started on.
 *
 * The pieces live in research/batch/ (types, shared, detect, acpx, agents (a table), tasks, executor,
 * local/ (including local/runner.ts), remote/, plan, report, deps, cli). This file stays the entry point.
 */

import { pathToFileURL } from "node:url";
import { batch } from "./batch/index.ts";

export * from "./batch/index.ts";

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await batch(process.argv.slice(2));
}
