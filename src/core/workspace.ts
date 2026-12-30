/**
 * Where wiz-browser keeps its playbooks, site memory, logs, and session state, like Claude Code's ~/.claude and .claude:
 *
 * user     $WIZ_BROWSER_HOME, or ~/.wiz-browser
 *   playbooks/       personal playbooks (<id>.toml) and site profiles (<site>/_site.toml)
 *   playbooks-state/ last recorded regression check verdicts per playbook
 *   memory/          site memory from earlier runs (per host, no typed values)
 *   runs/            run logs, which hold page text; old ones are removed (src/storage/runs.ts)
 *   state/           open sessions, saved profiles, and saved sign-ins (auth/)
 * project  the nearest .wiz-browser/ from the current directory up (see projectRoot for where the search ends)
 *   playbooks/       the same for this project; a project file wins over the user's
 *   playbooks-state/ check verdicts of this project's playbooks (kept out of git)
 *   memory/          site memory of local pages (kept out of git)
 *
 *
 * Sign-ins and logs never go into a project. The Jev key comes only from the environment (TYPESAFE_API_KEY).
 */

import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDir } from "./fs.ts";

export type Scope = "project" | "user";
const FOLDER = ".wiz-browser";

function expandUser(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

/** The user's folder: $WIZ_BROWSER_HOME, or ~/.wiz-browser. */
export function home(): string {
  const set = process.env.WIZ_BROWSER_HOME;
  if (set) return resolve(expandUser(set));
  return join(homedir(), FOLDER);
}

/** Where the session state and saved profiles live. */
export function stateHome(): string {
  return join(home(), "state");
}

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isInside(path: string, folder: string): boolean {
  const rel = relative(folder, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * The nearest existing .wiz-browser/ from cwd up; null when there is none. Below the home directory the search ends
 * before it. Elsewhere it ends at the git root, or at cwd outside git: a folder further up may be anyone's (/tmp), and
 * its browsers.json can run commands.
 */
export function projectRoot(cwd = process.cwd()): string | null {
  const user = home();
  const start = resolve(cwd);
  const homeDir = realPath(homedir());
  const last = isInside(realPath(start), homeDir) ? null : realPath(gitRoot(start) ?? start);
  for (let dir = start; realPath(dir) !== homeDir; dir = dirname(dir)) {
    const candidate = join(dir, FOLDER);
    if (candidate !== user && isDir(candidate)) return candidate;
    if (realPath(dir) === last || dirname(dir) === dir) break;
  }
  return null;
}

const gitRoots = new Map<string, string | null>();

function gitRoot(cwd: string): string | null {
  if (!gitRoots.has(cwd)) gitRoots.set(cwd, findGitRoot(cwd));
  return gitRoots.get(cwd) ?? null;
}

function findGitRoot(cwd: string): string | null {
  try {
    const out = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, stdio: ["ignore", "pipe", "ignore"] });
    return out.toString().trim() || null;
  } catch {
    return null;
  }
}

/** The .wiz-browser/ of the project the cwd is in (an existing one, or a git repository's); null outside any. */
export function projectHome(cwd = process.cwd()): string | null {
  const existing = projectRoot(cwd);
  if (existing) return existing;
  const root = gitRoot(cwd);
  return root ? join(root, FOLDER) : null;
}

/** Where a project's .wiz-browser/ is or will be: the nearest one, else the git root's, else the cwd's. */
export function projectWriteRoot(cwd = process.cwd()): string {
  return projectRoot(cwd) ?? join(gitRoot(cwd) ?? resolve(cwd), FOLDER);
}

/** The folder for a scope, whether or not it exists yet. */
export function scopeRoot(scope: Scope): string {
  return scope === "user" ? home() : projectWriteRoot();
}

/** Existing scopes to read, project first. */
export function roots(): { scope: Scope; dir: string }[] {
  const found: { scope: Scope; dir: string }[] = [];
  const project = projectRoot();
  if (project) found.push({ scope: "project", dir: project });
  found.push({ scope: "user", dir: home() });
  return found;
}
