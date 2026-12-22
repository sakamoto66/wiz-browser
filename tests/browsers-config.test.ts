// biome-ignore-all lint/suspicious/noTemplateCurlyInString: ${VAR} is browsers.json syntax.
/** browsers.json: where it is read from, what it refuses, and how it is filled in. */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { home } from "../src/core/workspace.ts";
import { expand, type LocalDef, loadBrowsers } from "../src/engines/config.ts";
import { browserNames, chooseEngine, engineFor } from "../src/engines/index.ts";
import { localCommand } from "../src/engines/local.ts";
import { resolveEngine } from "../src/service/runtime.ts";
import * as session from "../src/storage/session.ts";
import { tmpPath } from "./helpers.ts";

function write(dir: string, content: unknown): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "browsers.json"), typeof content === "string" ? content : JSON.stringify(content));
}

const local = (command: string) => ({ type: "local", command, args: ["--port", "{port}"] });

test("a project entry replaces the user's entry of the same name, and either replaces a built-in", () => {
  const cwd = tmpPath();
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
  write(home(), { default: "a", browsers: { a: local("user-a"), b: local("user-b") } });
  write(join(cwd, ".wiz-browser"), {
    default: "b",
    browsers: { a: local("project-a"), chrome: { type: "local", ref: "chrome", command: "chromium" } },
  });
  const loaded = loadBrowsers();
  expect(loaded.fallback).toBe("b");
  expect(loaded.entries.get("a")?.def).toMatchObject({ command: "project-a" });
  expect(loaded.entries.get("b")?.def).toMatchObject({ command: "user-b" });
  expect(browserNames()).toEqual(["auto", "chrome", "chrome:windows", "headless-shell", "a", "b"]);
  expect(engineFor("chrome").capabilities.files).toBe(true);
  expect(() => engineFor("nope")).toThrow(/Unknown browser nope\. Available: auto, chrome, .*, a, b/);
});

test("the browser is the one asked for, then WIZ_BROWSER_ENGINE, then default, then auto", () => {
  write(home(), { default: "mine", browsers: { mine: local("x") } });
  vi.stubEnv("WIZ_BROWSER_ENGINE", "");
  expect(resolveEngine({})).toBe("mine");
  vi.stubEnv("WIZ_BROWSER_ENGINE", "chrome");
  expect(resolveEngine({})).toBe("chrome");
  expect(resolveEngine({ browser: "mine" })).toBe("mine");
});

test("auto uses a headless shell that is only defined in the file", () => {
  write(home(), { browsers: { "headless-shell": { type: "local", ref: "headless-shell", command: "/opt/shell" } } });
  expect(chooseEngine("auto", { headed: false, profile: null })).toBe("headless-shell");
  expect(chooseEngine("auto", { headed: true, profile: null })).toBe("chrome");
});

test.each([
  ["not JSON", "{", /is not valid JSON/],
  ["an unknown top key", { browser: {} }, /unknown key "browser"/],
  ["an unknown type", { browsers: { a: { type: "http" } } }, /browsers\.a\.type must be/],
  ["an unknown key", { browsers: { a: { ...local("x"), evn: {} } } }, /unknown key "evn"/],
  ["a missing command", { browsers: { a: { type: "local" } } }, /browsers\.a\.command is required/],
  ["args that are not strings", { browsers: { a: { ...local("x"), args: [1] } } }, /args must be an array/],
  ["remote with no address", { browsers: { a: { type: "remote" } } }, /either url or session/],
  [
    "relay with headers",
    { browsers: { a: { type: "remote", url: "ws://x", headers: { a: "b" }, dedupe_targets: true } } },
    /cannot send headers/,
  ],
  ["the name auto", { browsers: { auto: local("x") } }, /is not a browser name/],
])("refuses %s", (_name, content, message) => {
  write(home(), content);
  expect(() => loadBrowsers()).toThrow(message);
});

test("variables are filled in from the environment, and a missing one is named without any value", () => {
  expect(expand("a-${X}-${Y:-d}", { X: "1" })).toBe("a-1-d");
  expect(() => expand("${MISSING}", {})).toThrow(/MISSING is not set/);
});

test("a local or remote browser has no window and no profile, and a missing command is an error", async () => {
  write(home(), { browsers: { mine: local("no-such-binary"), far: { type: "remote", url: "ws://127.0.0.1:1" } } });
  for (const engine of ["mine", "far"]) {
    await expect(session.startChrome({ engine, profile: "work" })).rejects.toThrow(/no saved profile/);
    await expect(session.startChrome({ engine, headed: true })).rejects.toThrow(/no window/);
  }
  await expect(session.startChrome({ engine: "mine" })).rejects.toThrow(/no-such-binary was not found/);
});

test("a browser without allowed_domains refuses to attach a session that has them", async () => {
  write(home(), { browsers: { far: { type: "remote", url: "ws://127.0.0.1:1" } } });
  await expect(engineFor("far").attach({ allowed_domains: ["a.test"] }, null)).rejects.toThrow(
    /cannot enforce allowed_domains/,
  );
});

test("ref names a built-in, and there is no chrome type", () => {
  write(home(), { browsers: { a: { type: "local", ref: "edge" } } });
  expect(() => loadBrowsers()).toThrow('.ref must be one of "chrome", "chrome:windows", "headless-shell"');
  write(home(), { browsers: { a: { type: "chrome" } } });
  expect(() => loadBrowsers()).toThrow('.type must be "local" or "remote"');
});

test("ref gives a definition of any name the features of that built-in", () => {
  write(home(), {
    browsers: {
      edge: { type: "local", ref: "chrome" },
      win: { type: "local", ref: "chrome:windows" },
      small: { type: "local", ref: "headless-shell" },
      chrome: local("not-chrome"),
    },
  });
  expect(engineFor("edge").capabilities).toEqual(engineFor("headless-shell").capabilities);
  expect(engineFor("edge").id).toBe("edge");
  expect(engineFor("win")).toMatchObject({ id: "win", windows: true });
  expect(engineFor("small")).toMatchObject({ id: "small", capabilities: { files: true } });
  // Without ref it is an ordinary command, whatever its name.
});

test("a definition with ref is the built-in with its keys over it and its args added", () => {
  vi.stubEnv("WIZ_TEST_CHROME", process.execPath);
  write(home(), {
    browsers: { mine: { type: "local", ref: "chrome", command: "${WIZ_TEST_CHROME}", args: ["--lang=ja"] } },
  });
  const def = loadBrowsers().entries.get("mine")?.def as LocalDef;
  expect(def).toMatchObject({ ref: "chrome", command: "${WIZ_TEST_CHROME}", profile: { folder: "profiles" } });
  expect(def.args?.at(-1)).toBe("--lang=ja");
  const { command, args } = localCommand(def, { port: 9, id: "x" }, { dataDir: "d" });
  expect(command).toBe(process.execPath);
  expect(args).toContain("--remote-debugging-port=9");
  expect(args).toContain("--user-data-dir=d");
});

test("profile and window arguments go where they are marked, else at the end, and only when asked", () => {
  const def = {
    type: "local" as const,
    command: "docker",
    args: ["run", "{profile_args}", "image"],
    profile: { args: ["-v", "{profile}:/data"] },
    headed: { args: ["--headed"] },
  };
  const instance = { port: 1, id: "x" };
  expect(localCommand(def, instance).args).toEqual(["run", "image"]);
  expect(localCommand(def, instance, { folder: "/p", headed: true }).args).toEqual([
    "run",
    "-v",
    "/p:/data",
    "image",
    "--headed",
  ]);
});

test("profile and headed belong to what wiz-browser starts from a definition", () => {
  for (const def of [{ type: "remote", url: "ws://127.0.0.1:1", headed: { args: [] } }]) {
    write(home(), { browsers: { a: def } });
    expect(() => loadBrowsers()).toThrow("has an unknown key");
  }
  write(home(), { browsers: { a: { ...local("x"), profile: {} } } });
  expect(() => loadBrowsers()).toThrow("profile.args is required");
});

test("a local browser is allowed uploads, downloads and HAR, a remote one is not, and {cwd} is filled in", () => {
  const def = { type: "local" as const, command: "x", args: ["-v", "{cwd}:{cwd}:ro"] };
  write(home(), { browsers: { mine: def, far: { type: "remote", url: "ws://127.0.0.1:1" } } });
  expect(engineFor("mine").capabilities).toMatchObject({ files: true, downloads: true });
  expect(engineFor("far").capabilities).toMatchObject({ files: false, downloads: false });
  write(home(), { browsers: { far: { type: "remote", url: "ws://127.0.0.1:1", remote_tmp_dir: "/tmp/in" } } });
  expect(engineFor("far").capabilities).toMatchObject({ files: false, downloads: true });
  expect(localCommand(def, { port: 1, id: "a" }).args).toEqual(["-v", `${process.cwd()}:${process.cwd()}:ro`]);
});
