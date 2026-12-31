/** Tests never read or write the person's ~/.wiz-browser and never call Jev or start acpx. */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, vi } from "vitest";
import { defaults } from "../research/batch/deps.ts";
import { deps } from "../src/commands/context.ts";

// Tests run from the checkout, which is itself a project: its site memory must not be read or written.
vi.mock("../src/core/workspace.ts", async (load) => {
  const real = await load<typeof import("../src/core/workspace.ts")>();
  const checkout = resolve(import.meta.dirname, "..");
  return {
    ...real,
    projectHome: (cwd = process.cwd()) => (resolve(cwd) === checkout ? null : real.projectHome(cwd)),
  };
});

const blockJev = () => {
  throw new Error("Tests never call Jev. Replace deps.policy");
};

const blockAcpx = () => {
  throw new Error("Tests never start acpx. Give batch() a fake deps.acpx");
};

const blockCloud = () => {
  throw new Error("Tests never start claude --cloud or cloudflared. Give batch() fake deps");
};

// A git hook in a linked worktree sets these, and git then takes any temporary folder for a repository.
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete process.env[name];

deps.policy = blockJev;
// The batch's real deps: a test that forgets to pass its own would start a host on the person's subscription.
defaults.acpx = blockAcpx;
defaults.acpxVersion = blockAcpx;
defaults.warm = blockAcpx;
defaults.launchCloud = blockCloud;
defaults.openCollector = blockCloud;

const original = { ...deps };

beforeEach(() => {
  vi.stubEnv("WIZ_BROWSER_HOME", join(mkdtempSync(join(tmpdir(), "wiz-browser-test-")), "workspace"));
  vi.stubEnv("WIZ_BROWSER_ENGINE", "chrome"); // Output must not depend on which browsers this machine has.
  vi.stubEnv("WIZ_BROWSER_SCREENSHOTS", ""); // A test turns capture on itself; the person's shell may have it on.
  vi.stubEnv("WIZ_BROWSER_HAR", ""); // Same for HAR capture: opt-in per test.
  vi.stubEnv("WIZ_BROWSER_AUX", ""); // Same for auxiliary LLM: opt-in per test.
  vi.stubEnv("WIZ_BROWSER_AUX_VISION", ""); // Same for auxiliary Vision: opt-in per test.
  vi.stubEnv("WIZ_BROWSER_RESEARCH_BATCHES", join(mkdtempSync(join(tmpdir(), "wiz-browser-test-")), "batches.db"));
  deps.policy = blockJev;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  Object.assign(deps, original);
});
