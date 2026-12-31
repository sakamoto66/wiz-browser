/**
 * Shows research runs' progress while they run, from another terminal. Not shipped: run it from the research
 * repository as `node research/progress.ts [options]` (see USAGE). With none of the options that name runs (--tasks,
 * the counts, --since, --dir, --events, --log) it is the machine's dashboard of all batches (progress/dashboard.ts),
 * which research/batch.ts prints per run.
 *
 * It only reads what wiz-browser already writes:
 *   WIZ_BROWSER_HOME/state/session[-ID].json  an open session: its task, attempt, start time, log path, browser pid
 *   WIZ_BROWSER_HOME/state/session[-ID].lock  held while a wiz-browser command (start, run, answer, ...) runs
 *   the run log (.jsonl)                    one line per event, written as it happens; run_end carries verified
 *   OUT_DIR/ID/eval_result.json             for WebArena, its top-level score and status only
 * The run log is under WIZ_BROWSER_HOME/runs/, or OUT_DIR/ID/wiz-browser.jsonl for research/webarena.ts. With no --dir, it
 * looks in $WIZ_BROWSER_HOME, ~/.wiz-browser, and this checkout (where WIZ_BROWSER_HOME may point, and where webarena writes).
 *
 * Not in the records, so not shown: when each event happened (only the start is logged; quiet times come from the
 * log's modification time), what the host is doing between commands, Jev's decision before it is acted on, and how many
 * runs are planned (give --tasks or a count).
 *
 * Page text, typed values, the session's values, verify()'s evidence (it may hold the expected answer), and the rest
 * of eval_result.json are never printed: steps show the control's label, clipped and stripped of control characters,
 * and values by their labels.
 */

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { dashboardRuns, registryFile } from "./batch/registry.ts";
import { collect, type Options, type Plan, parseTaskList } from "./progress/board.ts";
import { manualRoots, newKept, screen } from "./progress/dashboard.ts";
import { type Deps, events, type IO } from "./progress/events.ts";
import { clip, defaultRoots, findSessions } from "./progress/records.ts";
import { render } from "./progress/render.ts";

const USAGE = `usage: node research/progress.ts [--once] [--stall MIN]      the dashboard of all batches
       node research/progress.ts [--tasks LIST | --research N --webarena N | --total N] [--name NAME] [--since WHEN]
                                 [--stall MIN] [--dir DIR]... [--once] [--events | --log FILE]

Shows the progress of /wiz-browser-research and /wiz-browser-webarena-research runs, from another terminal.

The dashboard (no option but --once and --stall) shows the batch whose turn it is, the runs made without a batch in
the last hour, the batches waiting for their turn, and the latest batches that ended.

The board (with --tasks, a count, --since or --dir) counts runs per skill against the plan, lists the open runs and whether they move, and redraws every second.

  --tasks LIST    the planned runs: task names and webarena/ID, comma-separated (a name twice is two runs),
                  e.g. --tasks hotel_filter,qty_stepper,webarena/94,webarena/157
  --research N    planned /wiz-browser-research runs (any task); with --webarena N for WebArena runs
  --total N       planned runs of either skill
                  With no plan, the board shows no totals, not started, or ETA.
  --name NAME     optional label for the plan, shown as a "Plan:" line (left out when not given)
  --since WHEN    count runs started since WHEN: 30m, 2h, 14:05, or an ISO time. Default: when this started
                  (runs whose session is already open are counted too)
  --stall MIN     an open run with no new event for MIN minutes is shown as stalled (default 5)
  --dir DIR       board and events: where to look: a WIZ_BROWSER_HOME or a webarena --out-dir (repeatable).
                  Default: $WIZ_BROWSER_HOME, ~/.wiz-browser, and this checkout
  --once          print once and exit
  --events        one line per event instead of the board
  --log FILE      the events of this run log, until it ends
`;

const realDeps: Deps = { now: () => Date.now(), sleep: (ms) => new Promise((done) => setTimeout(done, ms)) };

/** 30m, 2h, 14:05 (today, or yesterday when that is still to come), or an ISO time. null when it is none of them. */
export function parseSince(text: string, now: number): number | null {
  const relative = /^(\d+)(m|h)$/.exec(text);
  if (relative) return now - Number(relative[1]) * (relative[2] === "h" ? 3_600_000 : 60_000);
  const clock = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (clock) {
    const at = new Date(now);
    at.setHours(Number(clock[1]), Number(clock[2]), 0, 0);
    return at.getTime() > now ? at.getTime() - 86_400_000 : at.getTime();
  }
  const iso = Date.parse(text);
  return Number.isFinite(iso) ? iso : null;
}

const count = (text: string | undefined) => (text && /^\d+$/.test(text) ? Number(text) : null);

interface Args {
  dirs: string[];
  logArg: string | null;
  once: boolean;
  eventsView: boolean;
  tasks: string[] | null;
  counts: { research: number; webarena: number; any: number };
  /** The plan options as given, for the header. */
  given: string[];
  since: number | null;
  stallMs: number;
  name: string | null;
}

/** Takes the option at argv[i], and its value if it has one. Returns the index it took last, or the error. */
function takeArg(args: Args, argv: string[], i: number, now: number): number | string {
  const arg = argv[i];
  const value = argv[i + 1];
  if (arg === "--once") args.once = true;
  else if (arg === "--events") args.eventsView = true;
  else if (!value) return `unrecognized argument: ${arg}`;
  else return takeValue(args, arg, value, i + 1, now);
  return i;
}

/** An option with a value, which is at index `at`. */
function takeValue(args: Args, arg: string, value: string, at: number, now: number): number | string {
  if (arg === "--name") args.name = value.trim() || null;
  else if (arg === "--dir") args.dirs.push(resolve(value));
  else if (arg === "--log") args.logArg = resolve(value);
  else if (arg === "--tasks") {
    args.tasks = parseTaskList(value);
    if (!args.tasks.length) return "--tasks needs task names or webarena/ID";
    args.given.push(`--tasks ${args.tasks.length}`);
  } else if ((arg === "--research" || arg === "--webarena" || arg === "--total") && count(value) !== null) {
    const n = count(value) as number;
    args.counts[arg === "--total" ? "any" : (arg.slice(2) as "research" | "webarena")] = n;
    args.given.push(`${arg} ${n}`);
  } else if (arg === "--since") {
    args.since = parseSince(value, now);
    if (args.since === null) return `--since: expected 30m, 2h, 14:05, or an ISO time, got ${value}`;
  } else if (arg === "--stall" && count(value)) args.stallMs = (count(value) as number) * 60_000;
  else return `unrecognized argument: ${arg}`;
  return at;
}

const hasCounts = (args: Args) => Boolean(args.counts.research || args.counts.webarena || args.counts.any);

/** The options, "help", or the first error. */
function readArgs(argv: string[], deps: Deps): Args | "help" | string {
  const args: Args = {
    dirs: [],
    logArg: null,
    once: false,
    eventsView: false,
    tasks: null,
    counts: { research: 0, webarena: 0, any: 0 },
    given: [],
    since: null,
    stallMs: 5 * 60_000,
    name: null,
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--help" || argv[i] === "-h") return "help";
    const took = takeArg(args, argv, i, deps.now());
    if (typeof took === "string") return took;
    i = took;
  }
  if (args.tasks && hasCounts(args)) {
    return "give either --tasks or counts (--research, --webarena, --total), not both";
  }
  return args;
}

/** Whether the options name no runs of their own: then the dashboard of all batches is shown. */
const isDashboard = (args: Args) =>
  !args.dirs.length && !args.logArg && !args.eventsView && !args.tasks && !hasCounts(args) && args.since === null;

async function dashboard({ once, stallMs }: Args, io: IO, deps: Deps): Promise<number> {
  const registry = registryFile();
  const kept = newKept(registry, manualRoots(), stallMs);
  /** The last screen that could be read, and what is shown now. */
  let read = "";
  let shown = "";
  while (true) {
    let next: string;
    try {
      // So that a batch started now does not open another one.
      if (!once && io.tty) dashboardRuns(registry);
      read = screen(kept, deps.now());
      next = read;
    } catch (error) {
      if (once) throw error;
      next = `${read}Could not read dashboard: ${clip(error instanceof Error ? error.message : error, 200)}\n`;
    }
    if (io.tty && !once) io.out(`\x1b[H\x1b[2J${next}(Ctrl-C to quit)\n`);
    else if (next !== shown) io.out(next);
    shown = next;
    if (once) return 0;
    await deps.sleep(2000);
  }
}

export async function progress(argv: string[], io: IO, deps: Deps = realDeps): Promise<number> {
  const args = readArgs(argv, deps);
  if (args === "help") {
    io.out(USAGE);
    return 0;
  }
  if (typeof args === "string") {
    io.out(`${args}\n${USAGE}`);
    return 2;
  }
  if (isDashboard(args) && !args.name) return dashboard(args, io, deps);
  const { dirs, logArg, once, eventsView, tasks, counts, given, since, stallMs, name } = args;
  const roots = dirs.length ? dirs : defaultRoots();
  if (logArg || eventsView) return events(roots, logArg, once, io, deps);

  const started = deps.now();
  const plan: Plan | null = tasks || hasCounts(args) ? { tasks, counts, source: given.join(" ") } : null;
  const options: Options = {
    roots,
    plan,
    name,
    origin: since ?? started,
    originSource: since === null ? "when this started; --since to change" : "--since",
    stallMs,
  };
  // Runs already open when the board starts are part of what it watches, whenever they started.
  const openAtOrigin = new Set(
    since === null ? findSessions(roots).flatMap((s) => (s.log ? [s.log] : [])) : ([] as string[]),
  );
  const logs = new Map();
  let shown = "";
  while (true) {
    const now = deps.now();
    const board = collect(options, logs, now, openAtOrigin);
    if (io.tty && !once) {
      io.out(`\x1b[H\x1b[2J${render(board, options, now)}(Ctrl-C to quit)\n`);
    } else {
      // Not a terminal: a new snapshot only when something other than the clock changed.
      const stable = render(board, options, now, true);
      if (stable !== shown) io.out(`${render(board, options, now)}\n`);
      shown = stable;
    }
    if (once) return 0;
    await deps.sleep(1000);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await progress(process.argv.slice(2), {
    out: (text) => process.stdout.write(text),
    tty: process.stdout.isTTY,
  });
}
