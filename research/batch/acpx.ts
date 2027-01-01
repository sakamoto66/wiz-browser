/**
 * The one way a batch starts a host: `acpx exec`, with acpx pinned to an exact version. This file builds the command
 * line, the environment and the working directory of a run, and reads what acpx wrote about it.
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { hostEnvNames } from "./agents/index.ts";
import { quote } from "./agents/shared.ts";
import { maskSecrets, type Secret } from "./redact.ts";
import { jsonLines } from "./shared.ts";
import type { Job, Json, Options, RunFile, TaskSource, UsageCounts, Workspace } from "./types.ts";

/** The acpx every run uses. The only place the version is written; each row records it. */
export const ACPX_VERSION = "0.24.0";
/** The time acpx waits for the host, in seconds; a batch kills a run that goes this long and a little more. */
export const LIMIT_S = 20 * 60;
export const KILL_GRACE_MS = 2 * 60_000;

/** What acpx exits with that a batch tells apart (acpx's EXIT_CODES). */
export const EXIT = { ok: 0, timeout: 3, denied: 5, interrupted: 130 } as const;

/**
 * What a run's child gets of the batch's environment: the system's own, the config folders of the hosts (each host's `keepEnv`), the proxy and
 * certificate settings, the Jev key that wiz-browser itself reads, and every `*_API_KEY`. How a host signs in (a login or a
 * key) is its tool's business: the batch neither controls nor checks it, so a key reaches the host when the tool is set
 * up to use one. Nothing else: no license key, no token, and none of the caller's session markers.
 */
const KEPT = new RegExp(
  `^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|TERM|COLORTERM|TMPDIR|TZ|DISPLAY|WAYLAND_DISPLAY|DBUS_SESSION_BUS_ADDRESS|LC_.*|XDG_.*|NVM_.*|WSL.*|[A-Z][A-Z0-9_]*_API_KEY|${hostEnvNames().join("|")}|[Hh][Tt][Tt][Pp][Ss]?_[Pp][Rr][Oo][Xx][Yy]|[Nn][Oo]_[Pp][Rr][Oo][Xx][Yy]|SSL_CERT_.*|NODE_EXTRA_CA_CERTS)$`,
);

/** The environment of a run: the part of the batch's own that is kept, plus the run's. */
export function childEnv(base: NodeJS.ProcessEnv, run: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) if (value !== undefined && KEPT.test(key)) env[key] = value;
  return { ...env, ...run };
}

/** The environment a task's run adds: what every host gets, then what its task source adds. */
export function runEnv(job: Job, home: string, options: Options, task: TaskSource): Record<string, string> {
  const env: Record<string, string> = { WIZ_BROWSER_HOME: home, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };
  // A run's child does not get the caller's environment, so what the caller set is named here.
  for (const name of [
    "TYPESAFE_MODEL",
    "WIZ_BROWSER_SCREENSHOTS",
    "WIZ_BROWSER_HAR",
    "WIZ_BROWSER_ENGINE",
    "WIZ_BROWSER_CLOAKBROWSER_URL",
    "WIZ_BROWSER_CLOAKBROWSER_IMAGE",
    "WIZ_BROWSER_CLOAKBROWSER_ARGS",
    "WIZ_BROWSER_CLOAKBROWSER_SEAT_WAIT_MS",
    "WIZ_BROWSER_STARTUP_MS",
    "WIZ_BROWSER_PLAN_KNOWLEDGE",
    "WIZ_BROWSER_MEMORY_SITE",
    "WIZ_BROWSER_AUX",
    "WIZ_BROWSER_AUX_VISION",
    "WIZ_BROWSER_PAGE_EXTRACT",
  ]) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  // A measured run ends at its close: asking the host to review it would add work no user asked for.
  env.WIZ_BROWSER_REVIEW = "0";
  return { ...env, ...task.env(job, options) };
}

// A domain ends in letters, so `package@0.95.0` is not taken for an address.
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}\b/;

// What an API key looks like in text: a vendor prefix and a long run of key characters (sk-..., sk-ant-..., AIza...).
const API_KEY_TEXT = /(?:sk-[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{30,})/;

// A line is JSON text: the `n` of an escaped line break is not part of the address or key after it, and taking it
// would leave a line that no longer parses, or a key that is not recognized.
const JSON_ESCAPE = /\\(?:u[0-9a-fA-F]{4}|.)/;
const EMAILS = new RegExp(`(${JSON_ESCAPE.source})|${EMAIL.source}`, "g");
const API_KEYS = new RegExp(`(${JSON_ESCAPE.source}|\\b)${API_KEY_TEXT.source}`, "g");

/**
 * A line of acpx's JSON output as it may be stored: the host's account line, which names the account's email and
 * organization, is dropped, the run's own keys are masked by value, and any other email or key by shape. Null drops
 * the line.
 */
export function redactLine(line: string, secrets: readonly Secret[] = []): string | null {
  if (line.includes('"_auth/status_update"')) return null;
  return maskSecrets(line, secrets)
    .replace(EMAILS, (_found, escaped?: string) => escaped ?? "[email]")
    .replace(API_KEYS, "$1[key]");
}

/** What a run's acpx log says. */
export interface AcpxLog {
  sessionId: string | null;
  stopReason: string | null;
  usage: UsageCounts | null;
  /** acpx's own error object, when its output ends with one. */
  error: { code: string | null; message: string } | null;
  /** The text of the host's last message, which is where a question to the user appears. */
  lastText: string;
}

/**
 * Gathers the host's messages from the protocol, fed one at a time. `text` is the last message; `recent` is the last
 * two messages in order, so an answer that ends the message before a short closing line is still found.
 */
export function lastMessage(): { add(line: Json): void; text(): string; recent(): string } {
  const parts = new Map<string, string>();
  const order: string[] = [];
  let last = "";
  return {
    add(line) {
      const update = line?.params?.update;
      if (update?.sessionUpdate !== "agent_message_chunk" || typeof update.content?.text !== "string") return;
      last = String(update.messageId ?? "");
      if (!parts.has(last)) order.push(last);
      parts.set(last, (parts.get(last) ?? "") + update.content.text);
    },
    text: () => parts.get(last) ?? "",
    recent: () =>
      order
        .slice(-2)
        .map((id) => parts.get(id) ?? "")
        .join("\n"),
  };
}

/** Reads `--format json` output: NDJSON of the protocol's messages. */
export function readAcpxLog(file: string): AcpxLog {
  const log: AcpxLog = { sessionId: null, stopReason: null, usage: null, error: null, lastText: "" };
  const message = lastMessage();
  for (const line of jsonLines(file) as Json[]) {
    if (!line || typeof line !== "object") continue;
    if (typeof line.result?.sessionId === "string") log.sessionId = line.result.sessionId;
    if (typeof line.result?.stopReason === "string") {
      log.stopReason = line.result.stopReason;
      const usage = line.result.usage;
      log.usage = usage && typeof usage === "object" ? numbers(usage) : null;
    }
    if (line.error && typeof line.error.message === "string") {
      log.error = { code: line.error.data?.acpxCode ?? null, message: line.error.message };
    }
    message.add(line);
  }
  log.lastText = message.text();
  return log;
}

const numbers = (usage: Record<string, unknown>): UsageCounts | null => {
  const entries = Object.entries(usage).filter((entry): entry is [string, number] => typeof entry[1] === "number");
  return entries.length > 0 ? Object.fromEntries(entries) : null;
};

/** Whether a host's last message ends by asking the user something, in either question mark. */
export const endsWithQuestion = (text: string): boolean => /[?？]\s*[)）」』"']*\s*$/.test(text.trim());

/** The summed usage of rows, per key; keys no run reported count 0. */
export function totalUsage(rows: Json[]): UsageCounts {
  const total: UsageCounts = {};
  for (const row of rows)
    for (const [key, value] of Object.entries(row.usage ?? {})) total[key] = (total[key] ?? 0) + Number(value);
  return total;
}

/** `.env`, `.env.local` and the like hold secrets, in any folder. */
const isEnvFile = (name: string) => name === ".env" || name.startsWith(".env.");

/** What a run's working directory does not carry: git, instruction files, runtime output, and folders it never reads. */
const NOT_COPIED = new Set([
  ".git",
  ".github",
  ".githooks",
  ".mcp.json",
  ".serena",
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
  "mcp_config.json",
  "runs",
  "state",
  "experiments",
  "coverage",
  "tests",
  "docs",
  "node_modules",
]);

/** The working directories made and not yet removed, so that a stopped batch can remove them. */
const liveDirs = new Set<string>();

/** Removes every working directory still there; for the batch's own stop. */
export function removeLiveRunDirs(): void {
  for (const dir of liveDirs) removeRunDir(dir);
}

function removeRunDir(dir: string): void {
  liveDirs.delete(dir);
  // Only what makeRunDir made. `rm -r` does not follow the node_modules link.
  if (resolve(dir).startsWith(`${resolve(tmpdir())}${sep}wiz-browser-run-`))
    rmSync(dir, { recursive: true, force: true });
}

export interface RunDir {
  dir: string;
  remove(): void;
}

/**
 * A working directory for one run. The skills are read from the working directory's `.claude/skills` and
 * `.agents/skills` alone, and the settings and their deny rules from its `.claude/settings.json`, so each run gets a
 * directory of its own: a copy of the checkout (it is the commit, since a batch refuses a changed tree), with
 * `node_modules` linked in. `node research/wiz-browser.ts` runs from it as from the checkout's root; a link to the
 * folder would not do, because those scripts compare the path node resolved with the one it was started with.
 */
export function makeRunDir(
  repo: string,
  settings: Record<string, unknown> | null,
  files: RunFile[] | ((dir: string) => RunFile[]) = [],
  workspace?: Workspace,
  playbooks = false,
): RunDir {
  const dir = mkdtempSync(join(tmpdir(), "wiz-browser-run-"));
  liveDirs.add(dir);
  try {
    const resolvedFiles = typeof files === "function" ? files(dir) : files;
    fill(repo, dir, workspace ? withDeny(settings, workspace.deny) : settings, resolvedFiles, playbooks);
    if (workspace) offer(repo, dir, workspace);
  } catch (error) {
    removeRunDir(dir);
    throw error;
  }
  return { dir, remove: () => removeRunDir(dir) };
}

/**
 * Whether a run's working directory carries a path of the checkout (`rel`, relative to its root, `/`-separated).
 * The one rule for both the copy and the check that a batch refuses changes by (cleanCommit), so the two cannot
 * disagree: a change to a path no run carries never stops a batch.
 */
export function carried(rel: string, playbooks: boolean): boolean {
  const parts = rel.split("/").filter((part) => part !== "" && part !== ".");
  const [first, second] = parts;
  if (first === undefined || NOT_COPIED.has(first)) return false;
  // Trained playbooks under research/playbooks/ are excluded when playbooks are off.
  if (first === "research" && second === "playbooks" && !playbooks) return false;
  if (parts.some(isEnvFile) || parts[parts.length - 1] === "settings.local.json") return false;
  for (let i = 0; i < parts.length - 1; i++) {
    const [part, next] = [parts[i], parts[i + 1]];
    // Worktrees of the checkout, not the checkout itself.
    if (part === ".claude" && next === "worktrees") return false;
    if (part !== ".wiz-browser") continue;
    // Project-local memory, playbook state, and playbooks never enter a run's working directory:
    // each run starts with its own isolated home (and receives playbooks only via home/playbooks/).
    if (next === "memory" || next === "playbooks-state" || next === "playbooks") return false;
  }
  return true;
}

function fill(
  repo: string,
  dir: string,
  settings: Record<string, unknown> | null,
  files: RunFile[],
  playbooks = false,
): void {
  for (const name of readdirSync(repo)) {
    if (!carried(name, playbooks)) continue;
    cpSync(join(repo, name), join(dir, name), {
      recursive: true,
      filter: (source) => carried(relative(repo, source).split(sep).join("/"), playbooks),
    });
  }
  if (existsSync(join(repo, "node_modules"))) symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"));
  if (settings) {
    mkdirSync(join(dir, ".claude"), { recursive: true });
    writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify(settings));
  }
  for (const file of files) {
    const path = join(dir, file.path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file.text, { mode: file.executable ? 0o755 : 0o644 });
  }
}

/** The settings with these rules denied too; null stays null, for a host that reads no settings. */
function withDeny(settings: Record<string, unknown> | null, deny: string[]): Record<string, unknown> | null {
  if (!settings) return null;
  const permissions = (settings.permissions ?? {}) as { deny?: string[] };
  return { ...settings, permissions: { ...permissions, deny: [...(permissions.deny ?? []), ...deny] } };
}

/** The variables that put a workspace's `wiz-browser` command first on the host's PATH. */
export function workspaceEnv(dir: string, path = process.env.PATH ?? ""): Record<string, string> {
  return {
    PATH: `${join(dir, "bin")}:${path}`,
    // Claude Code runs this before each Bash command: its shell snapshot would otherwise set PATH again.
    CLAUDE_ENV_FILE: join(dir, "bin", "env.sh"),
  };
}

/** Lists only the workspace's skills in the run's directory, and writes its `wiz-browser` command. */
function offer(repo: string, dir: string, workspace: Workspace): void {
  for (const host of [".claude", ".agents"]) {
    const skills = join(dir, host, "skills");
    // A symlink there is removed, not followed.
    rmSync(skills, { recursive: true, force: true });
    for (const name of workspace.skills) cpSync(join(repo, "skills", name), join(skills, name), { recursive: true });
  }
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const script = `#!/bin/sh\nexec node "$(dirname "$0")/../${workspace.command}" "$@"\n`;
  writeFileSync(join(bin, "wiz-browser"), script, { mode: 0o755 });
  writeFileSync(join(bin, "env.sh"), `export PATH=${quote(bin)}:"$PATH"\n`);
}

/** The arguments after `acpx`, for one run. `launch` names the host (see AgentAdapter.launch). */
export function acpxArgs(
  launch: string[],
  model: string | null,
  prompt: string,
  cwd: string,
  mcpConfig?: string | null,
): string[] {
  return [
    "--approve-all",
    "--format",
    "json",
    "--timeout",
    String(LIMIT_S),
    ...(mcpConfig ? ["--mcp-config", mcpConfig] : []),
    "--cwd",
    cwd,
    ...(model ? ["--model", model] : []),
    ...launch,
    "exec",
    prompt,
  ];
}
