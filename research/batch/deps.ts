/** The real implementations behind Deps: acpx, WebArena and git. */

import { execFileSync } from "node:child_process";
import { startCloakBrowserContainer } from "../lib/cloakbrowser-container.ts";
import { manualRoots, newKept, screen } from "../progress/dashboard.ts";
import { acquireResearchWeb } from "../web.ts";
import { listRunningWebArenaSites, resetShoppingAdminBookmarks } from "../webarena/commands.ts";
import { loadConfig } from "../webarena/config.ts";
import { listTasksPublic, loadTaskPublic, resolveDatasetPath } from "../webarena/dataset.ts";
import { ACPX_VERSION, childEnv, makeRunDir } from "./acpx.ts";
import { runAcpx } from "./acpx-run.ts";
import { codexHookHash } from "./agents/codex/index.ts";
import { opencodeParentModel } from "./agents/opencode/index.ts";
import { piDefaultModel } from "./agents/pi/index.ts";
import { armBrowser } from "./arm-chrome.ts";
import { detectCallerAgent } from "./detect.ts";
import { readMemorySnapshot } from "./local/auto-parallel.ts";
import { startSharedChrome } from "./local/shared-browser.ts";
import { registryFile } from "./registry.ts";
import { launchCloudSession } from "./remote/claude-cloud.ts";
import { openCollector } from "./remote/collector.ts";
import type { Deps } from "./types.ts";

let webarenaSitesCache: Map<number, string[]> | null = null;

function loadWebArenaTaskSites(id: number): string[] {
  if (!webarenaSitesCache) {
    const { config } = loadConfig(null);
    const { tasks } = listTasksPublic(resolveDatasetPath(config, null), config);
    webarenaSitesCache = new Map(tasks.map((task) => [task.task_id, task.sites]));
  }
  return webarenaSitesCache.get(id) ?? [];
}

/** Runs a webarena.ts site command (`reset-site`, `start-site`), naming the Deps method in any failure. */
function webarenaSiteCommand(what: string, command: string, site: string): void {
  try {
    execFileSync("node", ["research/webarena.ts", command, "--site", site], { encoding: "utf8", stdio: "pipe" });
  } catch (error) {
    const stderr = (error as { stderr?: string | Buffer }).stderr;
    const stderrText = typeof stderr === "string" ? stderr : Buffer.isBuffer(stderr) ? stderr.toString("utf8") : "";
    const firstLine = stderrText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    const detail = firstLine || (error instanceof Error ? error.message : String(error));
    throw new Error(`${what}(${site}) failed: ${detail}`);
  }
}

const trimmed = (command: string, args: string[]) => {
  try {
    return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
};

export const defaults: Deps = {
  registry: registryFile,
  acpx: runAcpx,
  armBrowser,
  openCollector,
  launchCloud: launchCloudSession,
  runDir: (settings, files, workspace, playbooks) => makeRunDir(process.cwd(), settings, files, workspace, playbooks),
  researchWeb: () => acquireResearchWeb(),
  acpxVersion: () => {
    const found = execFileSync("npx", ["-y", `acpx@${ACPX_VERSION}`, "--version"], {
      env: childEnv(process.env, {}),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (found !== ACPX_VERSION) throw new Error(`acpx ${found} ran, not the pinned ${ACPX_VERSION}`);
    return found;
  },
  warm: (command) => {
    // Fetches the adapter once, so that the runs under way together do not fetch it at the same time. Its own exit
    // code does not matter: it waits for a client and ends when its input does.
    const [bin, ...rest] = command.split(" ");
    try {
      execFileSync(bin, [...rest, "--help"], { env: childEnv(process.env, {}), stdio: "ignore", timeout: 120_000 });
    } catch {
      // Fetched or not, the runs say what they find.
    }
  },
  which: (command) => trimmed("which", [command]),
  hostVersion: (command) => trimmed(command, ["--version"]),
  codexHookHash,
  progress: () => screen(newKept(registryFile(), manualRoots(), 5 * 60_000), Date.now()),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  now: Date.now,
  defaultAgent: () => detectCallerAgent(),
  parentModel: () => opencodeParentModel(),
  piDefaultModel,
  env: process.env,
  webarenaIds: () => {
    const { config } = loadConfig(null);
    return listTasksPublic(resolveDatasetPath(config, null), config).tasks.map((task) => task.task_id);
  },
  webarenaTask: (id) => {
    const { config, path } = loadConfig(null);
    const dataset = resolveDatasetPath(config, null);
    const task = loadTaskPublic(dataset, id, config);
    return {
      intent: task.intent,
      startUrls: task.start_urls,
      dataset,
      config: path,
      responseFile: config.agent_response_file_name,
    };
  },
  webarenaTaskSites: (id) => loadWebArenaTaskSites(id),
  webarena: (args) => execFileSync("node", ["research/webarena.ts", ...args], { encoding: "utf8" }),
  resetWebArenaBookmarks: () => resetShoppingAdminBookmarks({ allowMissing: true }),
  resetWebArenaSite: (site) => webarenaSiteCommand("resetWebArenaSite", "reset-site", site),
  startWebArenaSite: (site) => webarenaSiteCommand("startWebArenaSite", "start-site", site),
  listRunningWebArenaSites: () => listRunningWebArenaSites(),
  startCloakBrowser: (options) => startCloakBrowserContainer(options),
  startSharedBrowser: () => startSharedChrome(),
  memorySnapshot: () => readMemorySnapshot(),
  // trimEnd only: a status line's leading space is porcelain's first status column, and cleanCommit parses it.
  git: (...args) => execFileSync("git", args, { encoding: "utf8", stdio: "pipe" }).trimEnd(),
  out: (text) => process.stdout.write(`${text}\n`),
};
