// biome-ignore-all lint/suspicious/noTemplateCurlyInString: ${VAR} is browsers.json syntax.
/** Regressions found by the fourth audit, round 2, in the life of a session and in what it leaves. No browser. */

import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { checkBrowsers } from "../src/commands/doctor-browser.ts";
import { home } from "../src/core/workspace.ts";
import { untilServing } from "../src/engines/attach.ts";
import { profileDir } from "../src/engines/chrome.ts";
import { localEngine } from "../src/engines/local.ts";
import { children } from "../src/engines/process.ts";
import { sessionWorker } from "../src/mcp/worker-client.ts";
import { executeSession } from "../src/service/index.ts";
import { validateUploadPath } from "../src/service/upload-path.ts";
import * as auth from "../src/storage/auth.ts";
import { distillRecordEvents } from "../src/storage/playbook/distill-record.ts";
import * as session from "../src/storage/session.ts";
import { fileFor } from "../src/storage/session-paths.ts";
import { tmpPath } from "./helpers.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

test("a process that dies does not take down a session another server opened under the same name", async () => {
  const script = join(tmpPath(), "worker.mjs");
  writeFileSync(
    script,
    "process.on('message', (m) => { if (m.name === 'die') process.exit(1); process.send({ id: m.id, result: 1 }); });",
  );
  const stop = vi.spyOn(session, "stopChrome").mockResolvedValue(undefined);
  const worker = sessionWorker({ script });
  await worker.call("browser_do", { session: "shop" });
  await worker.call("browser_session", { action: "close", session: "shop" });
  await worker.call("browser_do", { session: "own" });
  session.save({ engine: "chrome", pid: 999_999_999, profile: "" }, "own");
  session.save({ engine: "chrome", pid: 999_999_999, profile: "" }, "shop");
  // The parent of this test process: alive, and not this one.
  writeFileSync(fileFor("shop", "session", ".lock"), String(process.ppid));
  await expect(worker.call("die", {})).rejects.toThrow("process died");
  expect(session.load("shop")).not.toBeNull();
  expect(session.load("own")).toBeNull();
  expect(stop).toHaveBeenCalledOnce();
  session.clear("shop");
});

test("a browser that accepts a connection and never answers does not hold up an aborted start", async () => {
  const server = createServer(() => {});
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const controller = new AbortController();
  const waiting = untilServing(
    "slow",
    { url: `http://127.0.0.1:${port}`, headers: {} },
    { startupMs: 20_000, signal: controller.signal },
  );
  setTimeout(() => controller.abort(), 200);
  const started = performance.now();
  await expect(waiting).rejects.toThrow("slow startup aborted");
  expect(performance.now() - started).toBeLessThan(1400); // A shutdown waits 1.5 s, then the process exits.
  server.close();
});

test("a command is filled in as its arguments are, for a start and for doctor", async () => {
  const cwd = tmpPath();
  symlinkSync(process.execPath, join(cwd, "my-browser"));
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
  const def = { type: "local", command: "{cwd}/my-browser", args: ["-e", "0"] } as const;
  mkdirSync(home(), { recursive: true });
  writeFileSync(join(home(), "browsers.json"), JSON.stringify({ browsers: { mine: def } }));
  expect(checkBrowsers()).toMatchObject({ status: "OK" });
  const before = children.size;
  const start = localEngine("mine", { ...def, args: [...def.args] }).start({
    headed: false,
    profile: null,
    startupMs: 5000,
  });
  await expect(start).rejects.toThrow("mine did not start"); // It ran, and is not a browser.
  expect(children.size).toBe(before + 1);
});

test("a saved profile is not deleted under a session that is running on it", async () => {
  const folder = profileDir("linux", "work");
  mkdirSync(folder, { recursive: true });
  session.save({ engine: "chrome", pid: process.pid, saved_profile: "work", profile: folder }, "signed-in");
  const remove = () => executeSession({ action: "profile_delete", name: "work", browser: "chrome" });
  await expect(remove()).rejects.toThrow('Profile "work" is in use by session "signed-in"');
  expect(existsSync(folder)).toBe(true);
  session.save({ engine: "chrome", pid: 999_999_999, saved_profile: "work", profile: folder }, "signed-in");
  await remove(); // What a crash left does not block it.
  expect(existsSync(folder)).toBe(false);
  session.clear("signed-in");
});

test("a saved login is not uploaded, wherever WIZ_BROWSER_HOME is", () => {
  const cwd = tmpPath();
  vi.stubEnv("WIZ_BROWSER_HOME", join(cwd, "browser-data"));
  auth.save("work", { cookies: [], origins: [] });
  expect(() => validateUploadPath("browser-data/state/auth/work.json", cwd)).toThrow(/potential secret file/);
  writeFileSync(join(cwd, "work.json"), "{}");
  expect(validateUploadPath("work.json", cwd)).toMatch(/work\.json$/);
});

const steps = (events: Record<string, unknown>[]) =>
  distillRecordEvents(
    "a/b",
    events.map((event) => ({ type: "action", role: "textbox", ...event })),
    {},
  ).spec.steps;

test("a recorded Enter comes after the value it sent, and once with the button it pressed", () => {
  const enter = { operation: "press_enter", label: "Search", at_ms: 100 };
  const fill = { operation: "fill", label: "Search", value: "x", at_ms: 101 };
  const go = { operation: "click", role: "button", label: "Go", at_ms: 102 };
  const submit = { operation: "submit", role: "form", label: "", at_ms: 103 };
  const typed = 'Fill "Search" with {search}';
  expect(steps([enter, fill, go, submit])).toEqual([typed, 'Click "Go"']);
  expect(steps([enter, fill, submit])).toEqual([typed, 'Press Enter on "Search"']);
  expect(steps([{ ...enter, label: "Go", role: "button" }, go])).toEqual(['Click "Go"']);
  // Typed, left, and typed again before Enter: one field, one step.
  expect(steps([{ ...fill, at_ms: 50 }, enter, fill])).toEqual([typed, 'Press Enter on "Search"']);
  const secret = { ...fill, value: "<redacted>" };
  expect(steps([{ ...secret, at_ms: 50 }, enter, secret, go])).toEqual(["[person] Enter Search", 'Click "Go"']);
});

test("what a person does after Enter stays after it", () => {
  const enter = { operation: "press_enter", label: "Search", at_ms: 100 };
  const later = { operation: "click", role: "link", label: "Result", at_ms: 2000 };
  expect(steps([enter, later])).toEqual(['Press Enter on "Search"', 'Click "Result"']);
  expect(steps([enter, { operation: "fill", label: "Search", value: "y", at_ms: 3000 }])).toEqual([
    'Press Enter on "Search"',
    'Fill "Search" with {search}',
  ]);
});
