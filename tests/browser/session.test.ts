/** Choosing Chrome and profiles. The Windows Chrome is never started here. */

import { mkdirSync } from "node:fs";
import { expect, test, vi } from "vitest";
import { browserUrl, checkWindowsChrome, listProfiles, probes, profileDir } from "../../src/engines/chrome.ts";
import { builtinDefs } from "../../src/engines/config.ts";
import { shellProbe } from "../../src/engines/headless-shell.ts";
import { browserNames, chooseEngine, engineFor } from "../../src/engines/index.ts";
import { type Asked, localCommand } from "../../src/engines/local.ts";
import * as session from "../../src/storage/session.ts";
import { tmpPath } from "../helpers.ts";

test("session spec", () => {
  expect(session.parseSession("new")).toBeNull();
  expect(session.parseSession("profile:work")).toBe("work");
  for (const bad of ["profile:", "profile:../x", "attach:9222", "default"]) {
    expect(() => session.parseSession(bad)).toThrow(session.SessionError);
  }
});

function wsl() {
  vi.spyOn(probes, "onWsl").mockReturnValue(true);
  vi.spyOn(probes, "windowsChrome").mockReturnValue("/mnt/c/chrome.exe");
}

test("chrome:windows requires WSL, chrome.exe, and mirrored networking", () => {
  wsl();
  const mode = vi.spyOn(probes, "networkingMode").mockReturnValue("mirrored");
  expect(checkWindowsChrome()).toBeNull();
  mode.mockReturnValue("nat");
  expect(checkWindowsChrome()).toContain("mirrored");
});

test("chrome:windows off WSL fails clearly", async () => {
  vi.spyOn(probes, "onWsl").mockReturnValue(false);
  await expect(session.startChrome({ engine: "chrome:windows" })).rejects.toThrow(/not running on WSL/);
});

test("the Windows Chrome is a definition that is given a Windows path", () => {
  wsl();
  vi.spyOn(probes, "toWindows").mockReturnValue("C:\\p");
  const def = builtinDefs()["chrome:windows"];
  const { args } = localCommand(def, { port: 9, id: "x" }, { dataDir: "/mnt/c/p" });
  expect(args).toContain("--user-data-dir=C:\\p");
  expect(args).toContain("--remote-debugging-port=9");
  expect(args).toContain("--headless=new");
  expect(engineFor("chrome:windows")).toMatchObject({ windows: true, capabilities: { downloads: true } });
  expect(engineFor("chrome").windows).toBeUndefined();
});

test("local files go through wsl.localhost", () => {
  vi.spyOn(probes, "toWindows").mockImplementation(
    (path: string) => `\\\\wsl.localhost\\Ubuntu${path.replaceAll("/", "\\")}`,
  );
  const url = browserUrl("file:///home/u/hotel.html?scenario=travel", "windows");
  expect(url).toBe("file://wsl.localhost/Ubuntu/home/u/hotel.html?scenario=travel");
  expect(browserUrl("https://example.com/", "windows")).toBe("https://example.com/");
  expect(browserUrl("file:///x.html", "linux")).toBe("file:///x.html");
});

test("saved profiles live under home", () => {
  vi.stubEnv("WIZ_BROWSER_HOME", tmpPath());
  expect(listProfiles("linux")).toEqual([]);
  mkdirSync(profileDir("linux", "work"), { recursive: true });
  expect(listProfiles("linux")).toEqual(["work"]);
  expect(() => profileDir("linux", "../escape")).toThrow(session.SessionError);
});

test("an attached browser disconnects without closing Chrome or its page", async () => {
  const { Browser } = await import("../../src/browser/index.ts");
  const chrome = await session.startChrome();
  try {
    const first = await Browser.open("data:text/html,<title>kept</title>", { port: chrome.port });
    await first.close();
    const second = await Browser.open(null, { port: chrome.port });
    try {
      expect(await second.page.title()).toBe("kept");
    } finally {
      await second.close();
    }
  } finally {
    await session.stopChrome(chrome);
  }
});

test("a session id names its own files; the default keeps the old names", () => {
  session.use();
  expect(session.id()).toBe("default");
  const base = session.tabPath();
  session.use("work-1");
  expect(session.tabPath()).not.toBe(base);
  expect(session.tabPath()).toMatch(/tab-work-1$/);
  session.use();
  expect(session.tabPath()).toMatch(/\/tab$/);
});

test("an id is letters, digits, - and _, and is found in the arguments", () => {
  for (const bad of ["", "../x", "a b", "x".repeat(41), "a/b"]) expect(() => session.use(bad)).toThrow(/--id/);
  session.use();
  expect(session.idFrom(["finish", "--id", "b", "--status", "done"])).toBe("b");
  expect(session.idFrom(["finish", "--id=c"])).toBe("c");
  expect(session.idFrom(["finish"])).toBe("default");
});

test("a built-in reads as which Chrome it is", () => {
  expect(engineFor("chrome").label).toBe("linux Chrome");
  expect(engineFor("chrome:windows").label).toBe("windows Chrome");
});

test("only the Chrome family is built in", () => {
  expect(browserNames()).toEqual(["auto", "chrome", "chrome:windows", "headless-shell"]);
});

test("the headless shell has no window and no saved profile", async () => {
  const engine = "headless-shell";
  await expect(session.startChrome({ engine, headed: true })).rejects.toThrow(/no window/);
  await expect(session.startChrome({ engine, profile: "work" })).rejects.toThrow(/no saved profile/);
});

test("a missing headless shell is an error, not a crash", async () => {
  vi.stubEnv("PATH", tmpPath());
  vi.stubEnv("WIZ_BROWSER_HEADLESS_SHELL", "");
  vi.stubEnv("PLAYWRIGHT_BROWSERS_PATH", tmpPath());
  await expect(session.startChrome({ engine: "headless-shell" })).rejects.toThrow(
    /chrome-headless-shell was not found/,
  );
  vi.unstubAllEnvs();
});

test("the headless shell gets the page size and no --headless flag; Chrome keeps its window size", () => {
  const args = (name: "chrome" | "headless-shell", asked: Asked = {}) =>
    localCommand(builtinDefs()[name], { port: 1, id: "x" }, { dataDir: "p", ...asked }).args;
  expect(args("headless-shell")).toContain("--window-size=1280,720");
  expect(args("headless-shell")).not.toContain("--headless=new");
  expect(args("chrome")).toContain("--window-size=1280,807");
  expect(args("chrome")).toContain("--headless=new");
  expect(args("chrome", { headed: true })).not.toContain("--headless=new");
  const viewport = { width: 1000, height: 600 };
  expect(args("chrome", { viewport })).toContain("--window-size=1000,687");
  expect(args("headless-shell", { viewport })).toContain("--window-size=1000,600");
});

test("auto uses the headless shell for a run that needs no window or profile, and Chrome otherwise", () => {
  const shell = vi.spyOn(shellProbe, "binary").mockReturnValue("/x/chrome-headless-shell");
  const plain = { headed: false, profile: null };
  expect(chooseEngine("auto", plain)).toBe("headless-shell");
  expect(chooseEngine("auto", { ...plain, headed: true })).toBe("chrome");
  expect(chooseEngine("auto", { ...plain, profile: "work" })).toBe("chrome");
  shell.mockReturnValue(null);
  expect(chooseEngine("auto", plain)).toBe("chrome"); // no shell installed: what the run used before
  shell.mockReturnValue("/x/chrome-headless-shell");
  for (const named of ["chrome", "chrome:windows", "mine"]) expect(chooseEngine(named, plain)).toBe(named);
});
