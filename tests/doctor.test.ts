import { tmpdir } from "node:os";
/** Tests for `wiz-browser doctor`: environment diagnostics without network calls or secret leakage. */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { deps, FAILED, OK } from "../src/commands/context.ts";
import { type DoctorReport, doctorProbes } from "../src/commands/doctor.ts";
import { probes as chromeProbes } from "../src/engines/chrome.ts";
import { shellProbe } from "../src/engines/headless-shell.ts";
import * as auth from "../src/storage/auth.ts";
import { savePlaybook } from "../src/storage/playbook.ts";
import { cli } from "./helpers.ts";

beforeEach(() => {
  const emptyCwd = join(process.env.WIZ_BROWSER_HOME as string, "cwd");
  mkdirSync(emptyCwd, { recursive: true });
  vi.spyOn(process, "cwd").mockReturnValue(emptyCwd);
  vi.spyOn(doctorProbes, "nodeVersion").mockReturnValue("24.1.0");
  vi.spyOn(doctorProbes, "linuxChrome").mockReturnValue("/usr/bin/google-chrome");
  vi.spyOn(doctorProbes, "userHome").mockReturnValue(emptyCwd);
  vi.spyOn(chromeProbes, "onWsl").mockReturnValue(false);
  vi.spyOn(chromeProbes, "windowsChrome").mockReturnValue(null);
  vi.spyOn(chromeProbes, "networkingMode").mockReturnValue(null);
  vi.spyOn(shellProbe, "binary").mockReturnValue("/opt/chrome-headless-shell");
  vi.stubEnv("TYPESAFE_API_KEY", "ts_secret_should_never_be_printed");
  vi.stubEnv("TYPESAFE_MODEL", "");
});

afterEach(() => {
  vi.restoreAllMocks();
});

test("doctor reports READY when all prerequisites pass and never prints the API key", async () => {
  const { code, out } = await cli("doctor");
  expect(code).toBe(OK);
  expect(out).toContain("doctor");
  expect(out).toContain("[OK");
  expect(out).toContain("node");
  expect(out).toContain("v24.1.0 (>= 22)");
  expect(out).toContain("typesafe_api_key");
  expect(out).toContain("set (model: jev-1.16.0 (default))");
  expect(out).toContain("linux (/usr/bin/google-chrome)");
  expect(out).toContain("installed (/opt/chrome-headless-shell)");
  expect(out).toContain("READY");
  expect(out).not.toContain("ts_secret_should_never_be_printed");
});

test("doctor --json returns structured checks without leaking secrets", async () => {
  vi.stubEnv("TYPESAFE_MODEL", "jev-custom");
  const { code, out } = await cli("doctor", "--json");
  expect(code).toBe(OK);
  expect(out).not.toContain("ts_secret_should_never_be_printed");
  const report = JSON.parse(out) as DoctorReport;
  expect(report.ready).toBe(true);
  expect(report.checks.map((c) => c.name)).toEqual([
    "node",
    "chrome",
    "headless_shell",
    "browsers",
    "typesafe_api_key",
    "helper_llm",
    "workspace",
  ]);
  const apiCheck = report.checks.find((c) => c.name === "typesafe_api_key");
  expect(apiCheck?.detail).toBe("set (model: jev-custom)");
  const helperCheck = report.checks.find((c) => c.name === "helper_llm");
  expect(helperCheck).toEqual({
    name: "helper_llm",
    status: "INFO",
    detail: "OPENAI_API_KEY is not set (`hostless` is unavailable)",
  });
});

test("doctor reports what hostless.toml says without leaking the key", async () => {
  const home = mkdtempSync(join(tmpdir(), "doctor-hostless-"));
  vi.stubEnv("WIZ_BROWSER_HOME", home);
  vi.stubEnv("PROXY_KEY", "sk-helper-secret-xyz");
  writeFileSync(
    join(home, "hostless.toml"),
    '[services.proxy]\nbase_url = "https://proxy.example/v1/"\napi_key_env = "PROXY_KEY"\n[stand_in]\nservice = "proxy"\nmodel = "gpt-5-mini"\n[jobs]\nanswer = "host"\n',
  );
  const { code, out } = await cli("doctor", "--json");
  expect(code).toBe(OK);
  expect(out).not.toContain("sk-helper-secret-xyz");
  const report = JSON.parse(out) as DoctorReport;
  expect(report.checks.find((c) => c.name === "helper_llm")).toEqual({
    name: "helper_llm",
    status: "OK",
    detail:
      "PROXY_KEY set (model: gpt-5-mini, base_url: https://proxy.example/v1; first_step=none, values=stand-in, continue=stand-in, answer=host); used by `hostless` calls only",
  });
  writeFileSync(join(home, "hostless.toml"), "[jobs]\nanswer = 1\n");
  const broken = await cli("doctor");
  expect(broken.out).toContain("[FAIL] helper_llm");
});

test("doctor fails when Node.js is below 22 or TYPESAFE_API_KEY is missing", async () => {
  vi.spyOn(doctorProbes, "nodeVersion").mockReturnValue("20.11.0");
  vi.stubEnv("TYPESAFE_API_KEY", "   ");
  const { code, out } = await cli("doctor");
  expect(code).toBe(FAILED);
  expect(out).toContain("[FAIL] node");
  expect(out).toContain("requires Node.js 22 or later");
  expect(out).toContain("[FAIL] typesafe_api_key");
  expect(out).toContain("NOT READY");
});

test("doctor reports missing Linux Chrome and a failed Windows Chrome clearly", async () => {
  vi.spyOn(doctorProbes, "linuxChrome").mockReturnValue(null);
  const linux = await cli("doctor");
  expect(linux.code).toBe(FAILED);
  expect(linux.out).toContain("[FAIL] chrome");
  expect(linux.out).toContain("google-chrome was not found");
  expect(linux.out).toContain("fix:");

  vi.stubEnv("WIZ_BROWSER_ENGINE", "chrome:windows");
  const windows = await cli("doctor");
  expect(windows.code).toBe(FAILED);
  expect(windows.out).toContain("Cannot use the Windows Chrome: not running on WSL");
});

test("doctor checks the Windows Chrome on WSL mirrored and non-mirrored networking", async () => {
  vi.spyOn(chromeProbes, "onWsl").mockReturnValue(true);
  vi.spyOn(chromeProbes, "windowsChrome").mockReturnValue("/mnt/c/Program Files/Google/Chrome/Application/chrome.exe");
  vi.spyOn(chromeProbes, "networkingMode").mockReturnValue("mirrored");
  vi.stubEnv("WIZ_BROWSER_ENGINE", "chrome:windows");
  const mirrored = await cli("doctor", "--json");
  expect(mirrored.code).toBe(OK);
  const mirroredReport = JSON.parse(mirrored.out) as DoctorReport;
  expect(mirroredReport.checks.find((c) => c.name === "chrome")?.detail).toContain("windows (");

  vi.spyOn(chromeProbes, "networkingMode").mockReturnValue("nat");
  vi.stubEnv("WIZ_BROWSER_ENGINE", "chrome:windows");
  const notMirrored = await cli("doctor", "--json");
  expect(notMirrored.code).toBe(FAILED);
});

test("doctor summarizes playbooks and saved logins without printing auth contents", async () => {
  savePlaybook(
    {
      id: "demo/search",
      title: "Demo Search",
      status: "approved",
      domains: ["example.test"],
      start_url: "https://example.test",
      mode: "normal",
      facts: [],
      params: {},
      steps: ["Search"],
      checks: [],
    },
    "user",
  );
  auth.save("demo", { cookies: [], origins: [] });
  const { code, out } = await cli("doctor", "--json");
  expect(code).toBe(OK);
  const report = JSON.parse(out) as DoctorReport;
  const ws = report.checks.find((c) => c.name === "workspace");
  expect(ws?.detail).toContain("1 playbook(s) (1 approved, 0 draft)");
  expect(ws?.detail).toContain("1 saved login(s)");
});

test("doctor --vision verifies Jev Vision locateBox via stubbed policy", async () => {
  deps.policy = () => ({
    name: "stub",
    calls: [],
    config: () => ({ chooser: "jev-1.14.0" }),
    perceive: async () => {
      throw new Error("unused");
    },
    locateBox: async () => ({
      visible: 0.9,
      box: { top: 0.1, bottom: 0.2, left: 0.1, right: 0.2 },
      confidence: 0.85,
    }),
  });
  const { code, out } = await cli("doctor", "--vision", "--json");
  expect(code).toBe(OK);
  const report = JSON.parse(out) as DoctorReport;
  const vis = report.checks.find((c) => c.name === "jev_vision");
  expect(vis?.status).toBe("OK");
  expect(vis?.detail).toContain("jev-1.14.0");
});

test("doctor --browser chrome:windows says why the Windows side cannot be reached, without starting it", async () => {
  vi.spyOn(chromeProbes, "onWsl").mockReturnValue(true);
  vi.spyOn(chromeProbes, "networkingMode").mockReturnValue("nat");
  const { out } = await cli("doctor", "--browser", "chrome:windows", "--json");
  expect(JSON.parse(out).checks).toContainEqual({
    name: "start",
    status: "FAIL",
    detail: expect.stringContaining("not mirrored"),
  });
});

test("doctor warns about 1.0 names that 2.0 ignores, and stays READY", async () => {
  const quiet = await cli("doctor", "--json");
  expect((JSON.parse(quiet.out) as DoctorReport).checks.map((c) => c.name)).not.toContain("legacy");

  vi.stubEnv("WEBHAND_HOME", "/somewhere");
  vi.stubEnv("WIZ_BROWSER_KNOWLEDGE", "0");
  mkdirSync(join(process.cwd(), ".webhand"), { recursive: true });
  mkdirSync(join(process.env.WIZ_BROWSER_HOME as string, "knowledge"), { recursive: true });
  const { code, out } = await cli("doctor");
  expect(code).toBe(OK);
  expect(out).toContain("[WARN] legacy: ignored since 2.0:");
  expect(out).toContain("WEBHAND_HOME (use WIZ_BROWSER_HOME)");
  expect(out).toContain("WIZ_BROWSER_KNOWLEDGE (use WIZ_BROWSER_MEMORY)");
  expect(out).toContain(".webhand (move to ~/.wiz-browser/)"); // the user home is stubbed to the same folder as cwd
  expect(out).toContain("knowledge (move to memory/)");
  expect(out).not.toContain("/somewhere");
  expect(out).toContain("READY (1 warning)");
});
