/** The browser lists in refusals. These are their exact words. */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { home } from "../src/core/workspace.ts";
import { probes } from "../src/engines/windows-host.ts";
import { commandExit } from "./helpers.ts";
import { isolate } from "./jev.ts";

let cleanup: () => Promise<void>;

beforeEach(() => {
  ({ cleanup } = isolate());
  mkdirSync(home(), { recursive: true });
  const browsers = { mine: { type: "local", command: "x" }, far: { type: "remote", url: "ws://127.0.0.1:1" } };
  writeFileSync(join(home(), "browsers.json"), JSON.stringify({ browsers }));
  vi.spyOn(probes, "onWsl").mockReturnValue(true);
  vi.spyOn(probes, "windowsChrome").mockReturnValue("chrome.exe");
  vi.spyOn(probes, "networkingMode").mockReturnValue("mirrored");
});

afterEach(async () => {
  await cleanup();
});

const runDo = (...argv: string[]) => commandExit("do", "--goal", "g", "--url", "https://example.test/", ...argv);

test.each([
  [
    ["--engine", "far", "--download-dir", "."],
    "`download_dir` needs a browser on this machine, or `remote_tmp_dir` in the remote definition",
  ],
])("do %j says which engines to use", async (argv, message) => {
  expect(await runDo(...argv)).toBe(message);
});
