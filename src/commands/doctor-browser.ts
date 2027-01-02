/**
 * The browser checks of `wiz-browser doctor`: what browsers.json defines, and (--browser NAME) whether that browser
 * can really be started, read, clicked and stopped, (as warnings) hold a second tab, and enforce allowed_domains when
 * its definition says so. A browser with a command of its own is also tried (as warnings) for uploads, downloads and
 * HAR. Jev is never called.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Driver } from "../browser/driver.ts";
import { type BrowserDef, browserEnv, expand, expandAll, type LocalDef, loadBrowsers } from "../engines/config.ts";
import { shellProbe } from "../engines/headless-shell.ts";
import { engineFor } from "../engines/index.ts";
import { localCommand } from "../engines/local.ts";
import { isFile, which } from "../engines/process.ts";
import { checkWindowsSide, probes as chromeProbes } from "../engines/windows-host.ts";
import { resolveEngine } from "../service/runtime.ts";
import * as session from "../storage/session.ts";
import { deps } from "./context.ts";
import { checkDownload, checkHar, checkUpload } from "./doctor-features.ts";
import { checkDomainGuard } from "./doctor-guard.ts";

export interface DoctorCheck {
  name: string;
  status: "OK" | "WARN" | "FAIL" | "INFO";
  detail: string;
  fix?: string;
}

/** What a warning of the live check means for a run, and what to do about it. */
const WARN_FIX: Record<string, string> = {
  screenshot: "Vision fallback and `visual:` checks do not work here. Use chrome or headless-shell for them.",
  "second tab": "Use this browser only for work that stays in one tab.",
  "window.open": "A site that opens a popup or a new window does not work here. Use chrome or headless-shell for it.",
  "upload files": "Use chrome or headless-shell to upload. Some browsers need a setting (see the browser's template).",
  "download files": "Use chrome or headless-shell to download: here the file is lost without an error.",
  har: "Use chrome or headless-shell to record a HAR.",
};

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What would stop a definition from starting: an unset variable or a missing command. null when nothing is seen. */
function problem(def: BrowserDef): string | null {
  try {
    const env = browserEnv(def);
    const filled = (values: (string | undefined)[]) => {
      for (const value of values) if (value) expand(value, env);
    };
    if (def.type === "remote") {
      const { create, delete: end } = def.session ?? {};
      for (const headers of [def.headers, create?.headers, end?.headers]) expandAll(headers, env);
      filled([def.url, def.remote_tmp_dir, create?.url, end?.url]);
      return null;
    }
    filled([def.command, def.url, def.stop?.command]);
    for (const part of [def, def.profile, def.headed, def.headless, def.stop]) filled(part?.args ?? []);
    if (!def.command) return null;
    if (def.command === "{headless-shell}") return shellProbe.binary() ? null : "chrome-headless-shell was not found";
    if (def.command === "{windows-chrome}") return chromeProbes.windowsChrome() ? null : "chrome.exe was not found";
    const { command } = localCommand(def, { port: 0, id: "" });
    return isFile(command) || which(command) ? null : `${def.command} was not found`;
  } catch (error) {
    return message(error);
  }
}

/** A broken file fails; a definition that cannot start on this machine only warns, as others still work. */
export function checkBrowsers(): DoctorCheck {
  try {
    const { entries, fallback } = loadBrowsers();
    if (fallback && fallback !== "auto") engineFor(fallback);
    if (!entries.size) return { name: "browsers", status: "INFO", detail: "no browsers.json (built-in Chrome only)" };
    const problems: string[] = [];
    const listed = [...entries].map(([name, { def, source }]) => {
      const found = problem(def);
      if (found) problems.push(`${name}: ${found}`);
      const kind = def.type === "local" && def.ref ? `local, ref ${def.ref}` : def.type;
      return `${name} (${kind}, ${source})`;
    });
    const detail = `${listed.join("; ")}${fallback ? `; default ${fallback}` : ""}`;
    return problems.length
      ? { name: "browsers", status: "WARN", detail: `${detail}. Cannot start here: ${problems.join("; ")}` }
      : { name: "browsers", status: "OK", detail };
  } catch (error) {
    return { name: "browsers", status: "FAIL", detail: message(error), fix: "Fix browsers.json." };
  }
}

/** A definition of its own command, whose abilities are tried. */
function declared(def: BrowserDef | null | undefined): LocalDef | null {
  return def?.type === "local" && !def.ref ? def : null;
}

/** A remote definition that names a download folder has its downloads tried. */
function savesDownloads(def: BrowserDef | null | undefined): boolean {
  return def?.type === "remote" && Boolean(def.remote_tmp_dir);
}

const BUTTON = "wiz-browser check";
const CLICKED = "wiz-browser clicked";
/** A page made in about:blank, so no server is needed and nothing is fetched. */
const MAKE_PAGE = `document.body.innerHTML = '<button onclick="this.textContent=\\'${CLICKED}\\'">${BUTTON}</button>'`;
const OPENER = "wiz-browser open window";
const MAKE_OPENER = `document.body.innerHTML = '<button onclick="window.open(\\'about:blank\\')">${OPENER}</button>'`;
/** A browser without tabs may never answer, so the tab checks give up. */
const TAB_MS = 10_000;

async function within<T>(ms: number, run: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms / 1000} seconds`)), ms);
  });
  try {
    return await Promise.race([run, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function observed(driver: Driver, label: string) {
  const page = await driver.observe();
  const action = page.actions.find((candidate: { label?: string }) => candidate.label === label);
  if (!action) throw new Error(`the page does not show "${label}"`);
  return { page, action };
}

/** The button made by MAKE_PAGE, pressed, with the change read back. Doctor has no ledger, so it mints its own token. */
async function clickButton(driver: Driver, read: Awaited<ReturnType<typeof observed>>) {
  await driver.act(read.action, read.page, null, driver.mintPressToken?.());
  await observed(driver, CLICKED);
}

async function checkSecondTab(driver: Driver): Promise<void> {
  await driver.openTab();
  await driver.evaluate(MAKE_PAGE);
  await clickButton(driver, await observed(driver, BUTTON));
}

async function checkWindowOpen(driver: Driver): Promise<void> {
  await driver.evaluate(MAKE_OPENER);
  const { page, action } = await observed(driver, OPENER);
  const before = page.tabs?.count ?? 1;
  await driver.act(action, page, null, driver.mintPressToken?.());
  const after = (await driver.observe()).tabs?.count ?? 1;
  if (after <= before) throw new Error("no new tab that can be switched to was opened");
}

/**
 * Each step in order; after one fails only the stop still runs. The screenshot and tab steps only warn, and each
 * of them runs whatever the others gave.
 */
export async function checkLiveBrowser(asked: string): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  /** null when the step failed. */
  async function step<T>(name: string, run: () => Promise<[string, T]>, onFailure: "FAIL" | "WARN" = "FAIL") {
    try {
      const [detail, value] = await run();
      checks.push({ name, status: "OK", detail });
      return value;
    } catch (error) {
      const fix = onFailure === "WARN" ? WARN_FIX[name] : undefined;
      checks.push({ name, status: onFailure, detail: message(error), ...(fix ? { fix } : {}) });
      return null;
    }
  }

  // Uploads must come from under the working directory, so the checks work there.
  let dir: string | null = null;
  const state = await step("start", async () => {
    const engine = resolveEngine({ browser: asked });
    // A start on the Windows side would only say that the browser did not start.
    const unreachable = engineFor(engine).windows ? checkWindowsSide() : null;
    if (unreachable) throw new Error(unreachable);
    const entry = loadBrowsers().entries.get(engine)?.def;
    if (declared(entry) || savesDownloads(entry)) {
      dir = mkdtempSync(join(process.cwd(), ".wiz-browser-doctor-"));
    }
    const started = await deps.startChrome({ engine });
    const where = started.cdp ? " (a remote browser: this check connects to it)" : "";
    return [`${engine} started${where}`, started];
  });
  if (!state) {
    if (dir) rmSync(dir, { recursive: true, force: true });
    return checks;
  }

  let driver: Driver | null = null;
  /** Uploads, downloads and HAR: a browser that cannot do one still does everything else, so these only warn. */
  async function checkDownloads(used: Driver, folder: string): Promise<void> {
    const download = async () => [await within(TAB_MS * 2, checkDownload(used, folder)), true] as [string, boolean];
    await step("download files", download, "WARN");
  }
  async function checkAbilities(used: Driver, folder: string): Promise<void> {
    const upload = async () => [await within(TAB_MS * 2, checkUpload(used, folder)), true] as [string, boolean];
    await step("upload files", upload, "WARN");
    await checkDownloads(used, folder);
    const har = async () => {
      const found = await within(TAB_MS * 2, checkHar(used, folder));
      if (!found) throw new Error("not verified: the browser cannot reach a test server on this machine");
      return [found, true] as [string, boolean];
    };
    await step("har", har, "WARN");
  }

  const tried = async () => {
    driver = await step("connect", async () => {
      const folder = dir as string | null;
      // Uploads, downloads and HAR are tried in that folder.
      const recorded = folder && declared(state.browser) ? { har: { path: join(folder, "check.har") } } : {};
      const extra = folder ? { download_dir: folder, ...recorded } : {};
      const engine = engineFor(state.engine, state.browser ?? null);
      // A browser that others use too is tried as a session uses it, in a context of its own: not in someone's tab.
      const connected = await engine.attach(
        { ...state, ...extra },
        "about:blank",
        null,
        undefined,
        undefined,
        undefined,
        undefined,
        engine.capabilities.sharedContext,
      );
      connected.requirePressGate?.();
      await connected.evaluate(MAKE_PAGE);
      return ["connected", connected];
    });
    const used = driver;
    if (!used) return;
    const read = await step("observe", async () => ["read the page", await observed(used, BUTTON)]);
    if (!read) return;
    const clicked = await step("click", async () => {
      await clickButton(used, read);
      return ["clicked and saw the change", true];
    });
    if (!clicked) return;
    await step("screenshot", async () => [`${(await used.screenshot()).length} bytes`, true], "WARN");
    const second = async () => {
      await within(TAB_MS, checkSecondTab(used));
      return ["opened one and clicked in it", true] as [string, boolean];
    };
    await step("second tab", second, "WARN");
    const popup = async () => {
      await within(TAB_MS, checkWindowOpen(used));
      return ["the new window can be switched to", true] as [string, boolean];
    };
    await step("window.open", popup, "WARN");
    const def = declared(state.browser);
    if (def && dir) await checkAbilities(used, dir);
    else if (dir) await checkDownloads(used, dir);
    if (def?.allowed_domains) {
      try {
        checks.push({ name: "allowed_domains", ...(await within(TAB_MS * 2, checkDomainGuard(used))) });
      } catch (error) {
        checks.push({ name: "allowed_domains", status: "WARN", detail: `not verified: ${message(error)}` });
      }
    }
  };
  await tried();
  await step("stop", async () => {
    await (driver as Driver | null)?.close().catch(() => {});
    await session.stopChrome(state);
    return ["stopped", true];
  });
  if (dir) rmSync(dir, { recursive: true, force: true });
  return checks;
}
