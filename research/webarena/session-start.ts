/** Prepares a WebArena task's run before `do` starts: its output directory, run metadata, HAR path, and hooks. */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { IO } from "../../src/cli.ts";
import type { Hooks } from "../../src/commands/context.ts";
import { stamp } from "../../src/core/format.ts";
import { writeFileAtomic } from "../../src/core/fs.ts";
import * as workspace from "../../src/core/workspace.ts";
import type { StorageState } from "../../src/storage/auth.ts";
import type * as session from "../../src/storage/session.ts";
import { spawnWatcher } from "../session-reaper.ts";
import { preAuthenticate } from "./auth.ts";
import { loadConfig, resolveAutoLoginTargets } from "./config.ts";
import { loadTaskPublic, resolveDatasetPath } from "./dataset.ts";
import { maybeResetShoppingAdminBookmarks } from "./docker.ts";
import { uniqueHarPath } from "./har.ts";
import { parseTaskId, takeOptions } from "./options.ts";

export interface WebArenaSessionMeta {
  task_id: number;
  out_dir: string;
  task_dir: string;
  sites: string[];
  start_urls: string[];
  config_path: string | null;
  agent_response_file_name: string;
  eval_result_file_name: string;
  trace_file_name: string;
  har_file_name: string;
}

function currentGitRev(): string | null {
  try {
    return (
      execFileSync("git", ["rev-parse", "--short", "HEAD"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || null
    );
  } catch {
    return null;
  }
}

function updateRunMeta(outDir: string, datasetPath: string, sites: string[]): void {
  const metaPath = join(outDir, "run_meta.json");
  const now = new Date().toISOString();
  let existing: { created_at?: string; sites?: string[]; git_rev?: string | null } = {};
  if (existsSync(metaPath)) {
    try {
      existing = JSON.parse(readFileSync(metaPath, "utf8")) as typeof existing;
    } catch {
      existing = {};
    }
  }
  const mergedSites = [...new Set([...(existing.sites ?? []), ...sites])].sort();
  const payload = {
    created_at: existing.created_at ?? now,
    updated_at: now,
    git_rev: existing.git_rev ?? currentGitRev(),
    node_version: process.version,
    dataset_file: basename(datasetPath),
    sites: mergedSites,
  };
  writeFileAtomic(metaPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
}

const TASK_SUPPLIED_START_OPTIONS = ["goal", "url", "har"] as const;

/** Removes --goal/--url/--har from start args when --task-id is used, returning cleaned args and ignored flags. */
export function stripTaskSuppliedStartOptions(args: string[]): { args: string[]; ignored: string[] } {
  const { values, rest } = takeOptions(args, [...TASK_SUPPLIED_START_OPTIONS]);
  const ignored = TASK_SUPPLIED_START_OPTIONS.filter((name) => values[name] !== null).map((name) => `--${name}`);
  return { args: rest, ignored };
}

export interface PreparedWebArenaSession {
  taskId: number;
  task: ReturnType<typeof loadTaskPublic>;
  taskDir: string;
  harPath: string;
  autoLoginTargets: ReturnType<typeof resolveAutoLoginTargets>;
  hooks: Hooks;
}

/** Prepares taskDir, run_meta, HAR path, auto-login hooks, and Magento bookmark reset for a WebArena task start. */
export function prepareWebArenaSession(
  taskIdRaw: string,
  outDirRaw: string | null,
  options?: {
    dataset?: string | null;
    config?: string | null;
    explicitAuth?: boolean;
    io?: IO;
    watch?: boolean;
    sessionId?: string;
  },
): PreparedWebArenaSession {
  const taskId = parseTaskId(taskIdRaw);
  const { config, path: configPath } = loadConfig(options?.config ?? null);
  const datasetPath = resolveDatasetPath(config, options?.dataset ?? null);
  const task = loadTaskPublic(datasetPath, taskId, config);
  const outDir = resolve(outDirRaw ?? config.output_dir ?? join(workspace.home(), "runs", "webarena", stamp()));
  const taskDir = join(outDir, String(taskId));
  mkdirSync(taskDir, { recursive: true, mode: 0o700 });
  updateRunMeta(outDir, datasetPath, task.sites);
  const harPath = uniqueHarPath(taskDir, config.trace_file_name);
  const autoLoginTargets = options?.explicitAuth ? [] : resolveAutoLoginTargets(config, task.sites);

  const meta: WebArenaSessionMeta = {
    task_id: taskId,
    out_dir: outDir,
    task_dir: taskDir,
    sites: task.sites,
    start_urls: task.start_urls,
    config_path: configPath,
    agent_response_file_name: config.agent_response_file_name,
    eval_result_file_name: config.eval_result_file_name,
    trace_file_name: config.trace_file_name,
    har_file_name: basename(harPath),
  };

  const beforeStartHooks: Array<
    (chromeState: session.State, attachedSid?: string) => Promise<StorageState | undefined>
  > = [];
  if (options?.watch) {
    beforeStartHooks.push(async (chromeState, attachedSid) => {
      spawnWatcher(chromeState, attachedSid ?? options.sessionId);
      return undefined;
    });
  }
  if (autoLoginTargets.length) {
    beforeStartHooks.push(async (chromeState) => await preAuthenticate(chromeState, autoLoginTargets));
  }

  const hooks: Hooks = {
    task: `webarena_${taskId}`,
    log: process.env.WIZ_BROWSER_LOG || join(taskDir, "wiz-browser.jsonl"),
    meta: { webarena: meta },
    // The evaluator skips static files; recorded, one long run held 456 MB of them.
    harSkipStatic: true,
    ...(beforeStartHooks.length
      ? {
          beforeStart: async (chromeState, attachedSid) => {
            let authState: StorageState | undefined;
            for (const fn of beforeStartHooks) {
              const result = await fn(chromeState, attachedSid);
              if (result) authState = result;
            }
            return authState;
          },
        }
      : {}),
  };

  const silentIO: IO = { out: () => {}, err: () => {} };
  maybeResetShoppingAdminBookmarks(task.sites, options?.io ?? silentIO);
  return { taskId, task, taskDir, harPath, autoLoginTargets, hooks };
}
