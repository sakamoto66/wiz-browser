/** The dedicated Chrome of `--arms`: whether it can be used, and the verify() of a run that leaves its tab open. */

import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";
import type { Browser } from "../../src/browser/index.ts";
import { loadTask } from "../tasks.ts";
import type { ArmBrowser } from "./types.ts";

const POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";

/** Under WSL, the Windows Chrome main processes that are not the one with the CDP port; null when it cannot be told. */
function otherChromes(cdp: string): number | null {
  const port = new URL(cdp).port;
  const command =
    "@(Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Where-Object { " +
    `$_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch '--remote-debugging-port=${port}' }).Count`;
  try {
    const found = execFileSync(POWERSHELL, ["-NoProfile", "-Command", command], { encoding: "utf8", stdio: "pipe" });
    const count = Number(found.trim());
    return Number.isInteger(count) ? count : null;
  } catch {
    return null;
  }
}

async function withTabs<T>(cdp: string, origin: string, use: (tabs: import("playwright-core").Page[]) => Promise<T>) {
  const browser = await chromium.connectOverCDP(cdp, { timeout: 10_000 });
  try {
    const pages = browser.contexts().flatMap((context) => context.pages());
    return await use(pages.filter((page) => page.url().startsWith(origin)));
  } finally {
    await browser.close();
  }
}

export const armBrowser: ArmBrowser = {
  async up(cdp) {
    try {
      return (await fetch(new URL("/json/version", cdp), { signal: AbortSignal.timeout(5_000) })).ok;
    } catch {
      return false;
    }
  },
  otherChromes,
  closeTabs: (cdp, origin) =>
    withTabs(cdp, origin, async (tabs) => {
      for (const tab of tabs) await tab.close();
    }),
  async verify(cdp, origin, name) {
    const task = await loadTask(name);
    return withTabs(cdp, origin, async (tabs) => {
      for (const page of tabs) {
        // The parts of Browser that a task's verify() reads.
        const view = {
          page,
          context: page.context(),
          frames: () => page.frames(),
          evaluate: (expression: string) => page.evaluate(expression),
        };
        const verdict = await task.verify(view as unknown as Browser);
        if (verdict.success) return { verified: true, tabs: tabs.length, evidence: verdict.evidence };
      }
      return { verified: false, tabs: tabs.length, evidence: null };
    });
  },
};
