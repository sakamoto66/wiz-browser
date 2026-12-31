// biome-ignore-all lint/suspicious/noTemplateCurlyInString: {port} and ${VAR} are browsers.json syntax.
/** Third audit: what a `local` definition runs, and what `doctor` says. No browser is started. */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { DoctorReport } from "../src/commands/doctor.ts";
import type { LocalDef } from "../src/engines/config.ts";
import { localEngine } from "../src/engines/local.ts";
import { cli, tmpPath } from "./helpers.ts";

const START = { headed: false, profile: null, startupMs: 500 };

test("a url with {port} is the command's own address, so the command is run", async () => {
  const ran = join(tmpPath(), "ran");
  const def: LocalDef = { type: "local", command: "sh", args: ["-c", `echo {port} > ${ran}`] };
  const engine = localEngine("mine", { ...def, url: "ws://127.0.0.1:{port}/devtools/browser" });
  expect(engine.capabilities.sharedContext).toBeUndefined();
  await expect(engine.start(START)).rejects.toThrow("did not start");
  expect(Number(readFileSync(ran, "utf8"))).toBeGreaterThan(0);
});

test("a url without {port} is a browser already running: the command is not run", async () => {
  const ran = join(tmpPath(), "ran");
  const def: LocalDef = { type: "local", command: "sh", args: ["-c", `echo > ${ran}`], url: "http://127.0.0.1:1" };
  const engine = localEngine("mine", def);
  expect(engine.capabilities.sharedContext).toBe(true);
  await expect(engine.start(START)).rejects.toThrow("did not start");
  expect(existsSync(ran)).toBe(false);
});

test("stop is given the session's folder and page size", async () => {
  const said = join(tmpPath(), "said");
  const engine = localEngine("mine", {
    type: "local",
    command: "true",
    args: ["{data_dir}"],
    stop: { command: "sh", args: ["-c", `echo "[{data_dir}] {width}x{height}" > ${said}`] },
  });
  await expect(engine.start({ ...START, viewport: { width: 900, height: 700 } })).rejects.toThrow("did not start");
  expect(readFileSync(said, "utf8")).toMatch(/^\[\/.*wiz-browser-\w+\] 900x700\n$/);

  // An id no process has: only the stop command is left to run.
  const state = {
    pid: 2 ** 30,
    port: 1,
    profile: tmpPath(),
    saved_profile: null,
    viewport: { width: 800, height: 600 },
  };
  await engine.stop(state as never);
  expect(readFileSync(said, "utf8")).toBe(`[${state.profile}] 800x600\n`);
});

test("doctor fails on a WIZ_BROWSER_ENGINE that names no browser", async () => {
  vi.stubEnv("WIZ_BROWSER_ENGINE", "chorme");
  const report = JSON.parse((await cli("doctor", "--json")).out) as DoctorReport;
  const check = report.checks.find((c) => c.name === "engine");
  expect(check?.status).toBe("FAIL");
  expect(check?.detail).toContain("chorme");
  expect(report.ready).toBe(false);

  for (const known of ["auto", "headless-shell"]) {
    vi.stubEnv("WIZ_BROWSER_ENGINE", known);
    const good = JSON.parse((await cli("doctor", "--json")).out) as DoctorReport;
    expect(good.checks.some((c) => c.name === "engine")).toBe(false);
  }
});
