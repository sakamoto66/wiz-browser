/** The shapes shared by the batch entry, the task sources, the agent adapters and the runner. */

import type { OracleHint, RunSite } from "../tasks.ts";

/** What acpx reports as `usage` for a turn (inputTokens, outputTokens, ...); null when the host reports none. */
export type UsageCounts = Record<string, number>;
export type AgentName = "claude" | "codex" | "agy" | "opencode" | "pi";
// biome-ignore lint/suspicious/noExplicitAny: log, transcript and result lines are untyped JSON.
export type Json = any;

/** Verifier verdict: `ok` passed, `ng` failed, `pending` not judged yet. */
export type Verdict = "ok" | "ng" | "pending";

/** A verifier's verdict on one run, with its own note (a WebArena score, say) that never changes the vocabulary. */
interface Verification {
  verdict: Verdict;
  detail?: string;
}

/** One run. `data` belongs to its task source and nothing outside that source reads it. */
export interface Job {
  /** The selector as the batch names it: a tasks/ name, or webarena/ID. */
  spec: string;
  /** The name in results.jsonl and in the run log: a tasks/ name, or webarena_ID. */
  task: string;
  /** The task source: research, webarena, or a kind added later. */
  kind: string;
  data: unknown;
}

/** The paths a run must not read, and the command-line fragments it must not name. */
export interface TaskGuard {
  /** Files that hold expected answers or sign-ins. */
  files: string[];
  /** Folders whose contents the path tools must not read. */
  folders: string[];
  /** Folders inside the run's working directory whose contents neither path tools nor shell commands may read. */
  runFolders?: string[];
  /** Folders bash may name even though the path tools may not read them, such as the run's own out. */
  commandFolders: string[];
  /** The same command-line patterns in the forms the hosts match (`commandOnly` skips non-shell path checks). */
  commands: { regex: string; glob: string; commandOnly?: boolean }[];
}

/** One task session of a run: its log, and what its run_end says (null without one). */
export interface Session {
  log: string;
  status: string | null;
  verified: boolean | null;
  /** The browser actions: run_end's count, else the step lines written so far. */
  actions: number;
  run_end: boolean;
}

export interface TaskSource {
  kind: string;
  /** The namespace before `/`; null handles bare names (a tasks/ name). */
  prefix: string | null;
  /** The name used in messages, such as WebArena. */
  label: string;
  /** False when a task has one output folder and cannot be repeated. */
  repeatable: boolean;

  /** The names this source accepts, loaded once per batch. */
  list(deps: Deps): string[];
  parse(name: string, known: ReadonlySet<string>, deps: Deps): Job;

  /** Reads what prompt needs, before the commit is checked: nothing may wait between that check and the host's start. */
  load?(job: Job, deps: Deps): Promise<void>;
  /** The prompt that opens the run. `env` is what the run adds. */
  prompt(job: Job, out: string, env: Record<string, string>): string;
  /** Present when the run's host is to be an ordinary user of the skills, not a reader of a research skill. */
  workspace?(job: Job): Workspace;
  env(job: Job, options: Options): Record<string, string>;
  /** After the host exits, from its last messages; what it returns is added to the run's line. */
  afterRun?(job: Job, out: string, said: string): Json;
  /** The run logs to watch: one per started run. */
  logs(job: Job, home: string, out: string): string[];
  /** Every session of a run, for MULTI_SESSION; absent when they are not counted. */
  sessions?(job: Job, home: string): Session[];
  /** Directories the managed browser should mount for this task. */
  fixtures?(job: Job): string[];
  /** Null or absent when the run needs no extra guard. */
  guard?(job: Job, env: Record<string, string>, out: string): TaskGuard | null;

  /** The site a `tasks/` job is on and its start URL: what decides the site knowledge its run is given. */
  site?(job: Job): RunSite;
  /** Plain task goal/intent without answer-format boilerplate (used by Phase 1 Stage 2 facts extraction). */
  goal?(job: Job): string;
  /** Phase 1 training only (never called by batch.ts): extracts oracle hint for retry. */
  oracle?(job: Job, attemptOut: string, attemptRow: Json, deps: Deps): OracleHint;
  /** True when runs of this job must run one at a time even without --serial. */
  mustRunExclusively?(job: Job, deps: Deps): boolean;
  /** Optional NOTE lines explaining why runs were moved to the exclusive sequential queue. */
  exclusiveNotes?(jobs: Job[], deps: Deps): string[];
  /** Before the first pane starts, once per source. */
  beforeAll?(jobs: Job[], deps: Deps): void;
  /** Before each run; `firstOfKind` is true for the first run of this source. */
  beforeRun?(
    job: Job,
    context: { parallel: number; serial: boolean; exclusive: boolean; firstOfKind: boolean; resetSerial: boolean },
    deps: Deps,
  ): void;
  /** After all runs: scores and summary lines, in report order. */
  afterAll?(jobs: Job[], rows: Json[], out: string, deps: Deps): string[];
  /** Scores these finished runs now, during the batch (--eval-every); absent when a run is verified as it ends. */
  evalSome?(jobs: Job[], out: string, deps: Deps): void;
  /** Verifies one run from its line: the same verdict for every source; only how it judges differs. */
  verify?(row: Json, out: string): Verification;
  resultLine(row: Json): string;
  /** A legacy selector that means this source's spec, when selected. */
  serialAlias?(name: string, selected: ReadonlySet<string>): string | null;
}

/** Playbooks arm: `off` passes none; `dir` copies into `home/playbooks/` (`tracked`: `--playbooks on`). */
export type PlaybooksArm = { arm: "off" } | { arm: "dir"; dir: string; tracked: boolean };

export interface Options {
  model: string | null;
  full: boolean;
  out: string;
  playbooks?: PlaybooksArm;
}

export interface ProcessInfo {
  comm: string;
  ppid: number;
}

/** How one `acpx exec` ended. */
export interface AcpxExit {
  /** The exit code; null when the process was killed by a signal or never started. */
  code: number | null;
  /** True when the batch killed it for running past its limit. */
  killed: boolean;
  /** Why it did not start, when it did not. */
  error?: string;
  /** Why its log was not kept; the run itself ended as the other fields say. */
  logError?: string;
  /** Up to the host's last two messages joined by a newline, before the log's masking; absent when there was none. Never stored as it is. */
  said?: string;
}

/** What an arm of `--arms` changes in one run's start (see browser-arms.ts). */
export interface ArmRun {
  name: string;
  /** Whether the run gets the wiz-browser MCP server. */
  mcp: boolean;
  files: RunFile[];
  /** The environment the arm adds, given the run's working directory. */
  env(dir: string): Record<string, string>;
  /** The origin of the task's start page: where its tabs are looked for. */
  origin: string;
  /** The whole request, in place of the task source's. */
  prompt(): string;
}

/** The dedicated Chrome that the arms act on. */
export interface ArmBrowser {
  up(cdp: string): Promise<boolean>;
  /** Other Chrome processes of the machine, which Claude in Chrome could act on; null when it cannot be told. */
  otherChromes(cdp: string): number | null;
  /** Closes the tabs whose address starts with `origin`. */
  closeTabs(cdp: string, origin: string): Promise<void>;
  /** The task's verify() on the tabs of `origin`; one passing tab passes. */
  verify(cdp: string, origin: string, task: string): Promise<{ verified: boolean; tabs: number; evidence: unknown }>;
}

/** The receiver on this machine that remote workers send their results to. */
export interface Collector {
  /** Where to PUT `NAME.tar.gz`, as `<url>/NAME.tar.gz`. */
  url: string;
  /** The path of the archive once all of it has arrived; null until then. */
  received(name: string): string | null;
  close(): void;
}

/** A started cloud session. */
export interface CloudSession {
  id: string;
  url: string;
}

export interface Deps {
  armBrowser?: ArmBrowser;
  /** Opens the receiver for --remote, keeping what arrives in `inbox`. */
  openCollector?: (inbox: string) => Promise<Collector>;
  /** Starts a Claude Code cloud session from this checkout's branch with `prompt`. */
  launchCloud?: (prompt: string) => Promise<CloudSession>;
  /** The database of the machine's batches: whose turn it is, and what each batch plans and has done. */
  registry(): string;
  /**
   * Runs acpx, pinned to ACPX_VERSION, with `args` in `cwd` with exactly `env`, and writes its output, with account
   * names removed, to `log`. Kills it after `limitMs`.
   */
  acpx(
    args: string[],
    run: { cwd: string; env: Record<string, string>; log: string; limitMs: number },
  ): Promise<AcpxExit>;
  /**
   * A working directory for one run (see makeRunDir in acpx.ts), with these settings written to `.claude/settings.json`
   * and these files beside them.
   */
  runDir(
    settings: Record<string, unknown> | null,
    files?: RunFile[] | ((dir: string) => RunFile[]),
    workspace?: Workspace,
    playbooks?: boolean,
  ): { dir: string; remove(): void };
  /** The web server the research pages are read from, when the batch names a run's start URL before it starts. */
  researchWeb(): Promise<{ base: string; release(): Promise<unknown> }>;
  /** The version of the pinned acpx; throws when it cannot be run. Also fetches it once before the runs start. */
  acpxVersion(): string;
  /** Runs `command` once (`npx -y PACKAGE@VERSION`) so that its package is fetched before parallel runs need it. */
  warm(command: string): void;
  /** The absolute path of a command on PATH, or null. */
  which(command: string): string | null;
  /** `<command> --version`, trimmed; null when it cannot be read. */
  hostVersion(command: string): string | null;
  /** The hash codex reports for the guard hook of a run whose guard files are in `dir`; null if none. */
  codexHookHash(dir: string): Promise<string | null>;
  /** The text of the machine's dashboard (research/progress.ts), printed in the batch's terminal. */
  progress(): string;
  sleep(ms: number): Promise<unknown>;
  now(): number;
  defaultAgent(): AgentName;
  parentModel(): string | null;
  /** Pi's configured startup model (`provider/model`); null when Pi names none. */
  piDefaultModel(env?: Record<string, string | undefined>): string | null;
  /** The environment the batch reads its settings from, and the children inherit from; process.env by default. */
  env: Record<string, string | undefined>;
  /** The IDs in the WebArena dataset. */
  webarenaIds(): number[];
  /** What a user would ask for a WebArena task, and the files its run and its answer need. */
  webarenaTask(id: number): {
    intent: string;
    startUrls: string[];
    dataset: string;
    config: string | null;
    responseFile: string;
  };
  /** The sites belonging to a WebArena task ID. */
  webarenaTaskSites?: (id: number) => string[];
  /** Runs research/webarena.ts and returns its output. */
  webarena(args: string[]): string;
  /** Clears Magento Admin's persistent `ui_bookmark` grid state between WebArena arms/serial tasks. */
  resetWebArenaBookmarks?: () => { container: string; deleted: number } | null;
  /** Recreates a WebArena site container before a --serial task when --reset-serial is set. */
  resetWebArenaSite?: (site: string) => void;
  /** Starts a WebArena site's container when it is not reachable yet (called when the batch's turn comes). */
  startWebArenaSite?: (site: string) => void;
  /** Returns currently running WebArena site container IDs (used to warn on unused containers before a batch). */
  listRunningWebArenaSites?: () => string[];
  /** Starts a parent-managed disposable CloakBrowser container so license secrets stay out of child runs. */
  startCloakBrowser?: (options?: {
    fixtureDirs?: { hostPath: string; mountPath: string }[];
  }) => Promise<{ url: string; fixtureBaseUrl?: string; stop(): Promise<void> }>;
  /** Starts one shared headless browser for the whole batch (`--shared-browser`). */
  startSharedBrowser?: () => Promise<{ url: string; pid?: number; engine?: string; stop(): Promise<void> }>;
  /** Returns current OS memory headroom for auto-parallel scaling. */
  memorySnapshot?: () => { availableBytes: number | null; psiSomeAvg10: number | null };
  /** True when a detached MCP server referencing `runDir` is still alive during teardown. */
  hasLiveMcpForRunDir?: (runDir: string) => boolean;
  git(...args: string[]): string;
  out(text: string): void;
}

/** What a run's working directory offers its host in place of the repository's research skills. */
export interface Workspace {
  /** The skills of skills/ that the host lists, and no others. */
  skills: string[];
  /** The script that the `wiz-browser` command on the run's PATH runs, by its path in the directory. */
  command: string;
  /** True when the run reads its pages from the research web server. */
  web?: boolean;
  /** Permission rules the host is denied, for a host that reads them from its settings. */
  deny: string[];
}

/** An MCP server pinned to the run's research wrapper. */
export interface McpServerSpec {
  name: string;
  command: string;
  args: string[];
}

/** A file a run's working directory gets, by its path in it. */
export interface RunFile {
  path: string;
  text: string;
  executable?: boolean;
}

/** What differs between the hosts acpx can start: one adapter each, in agents/<tool>/index.ts. */
export interface AgentAdapter {
  name: AgentName;
  /** The default model; null names none, and the command passes no --model. */
  defaultModel: string | null;
  /** True when a batch has run a task through this host on the research machine; the rest are written but unconfirmed. */
  confirmed: boolean;
  /** How the wiz-browser MCP server is pinned: `acpx` passes `--mcp-config`, `host` pins it in host config/env. */
  mcp: "acpx" | "host";
  profile(full: boolean): "lean" | "full";
  /** What goes before `exec` to name the host: its acpx name, or `--agent COMMAND`; and the adapter that serves it. */
  launch(deps: Deps): { args: string[]; adapter: string; pinned: boolean; host: string | null };
  /**
   * The model for a run when --model is not given and the host has the caller's own to follow (OpenCode's selected
   * model, Pi's configured default); null passes none. Absent for a host whose model is `defaultModel`.
   */
  callerModel?(deps: Deps): string | null;
  /**
   * What the host recorded for a run's session, for a host whose prompt result leaves its usage out (Pi): the usage
   * summed per key, and the `provider/model` that answered last. Null when no record can be read for that session.
   */
  sessionRecord?(
    sessionId: string | null,
    env: Record<string, string | undefined>,
  ): { usage: UsageCounts | null; model: string | null } | null;
  /**
   * The settings a host reads from its working directory, written to `.claude/settings.json` (Claude's), with the
   * run's environment. Absent for a host that has none; its guard/MCP files are then in `runFiles`.
   */
  settings?(env: Record<string, string>, guard: TaskGuard | null | undefined, full: boolean): Record<string, unknown>;
  /** Names of environment variables a run's child keeps for this host, such as the folder of its own config. */
  keepEnv?: string[];
  /** How a batch started from this host is recognized; absent for a host that cannot be told. */
  detect?: {
    /** True when the caller's environment has this host's session markers. */
    env(env: Record<string, string | undefined>): boolean;
    /** What the name of one of the caller's ancestor processes looks like. */
    process: RegExp;
    /** Markers looked at last, when neither the environment nor an ancestor named a host. */
    lateEnv?(env: Record<string, string | undefined>): boolean;
  };
  /** Files written to the run's working directory for guard rules and/or host-specific MCP pinning. */
  runFiles?(dir: string, guard: TaskGuard | null, mcp: McpServerSpec | null): RunFile[];
  /** The environment those files need, given the working directory they were written to. */
  guardEnv?(dir: string): Record<string, string>;
  /** The environment a host needs in a run (e.g. codex sandbox mode, MCP server registration, or guard hooks). */
  hostEnv?(dir: string, guarded: boolean, deps: Deps, mcp: McpServerSpec | null): Promise<Record<string, string>>;
  /** Which isolation items this host can apply, for the row's `isolation` and the docs. */
  isolation(guarded: boolean, full: boolean): Isolation;
}

/** What a run did and did not separate from the user's setup, by item name. */
export interface Isolation {
  applied: Record<string, string>;
  not_applied: Record<string, string>;
}
