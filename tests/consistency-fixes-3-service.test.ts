/** Regressions found by the third audit in the MCP, service and storage code. No browser and no model calls. */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { runAgent } from "../src/agent/index.ts";
import type { Actor } from "../src/agent/outcomes.ts";
import { deps } from "../src/commands/context.ts";
import { hostAllowed } from "../src/core/hosts.ts";
import { Recorder } from "../src/core/metrics.ts";
import { sessionWorker } from "../src/mcp/worker-client.ts";
import { latestCheckItems } from "../src/service/do-result.ts";
import { resolveSessionSpec } from "../src/service/do-spec.ts";
import { enablePersistentMode, executePlaybook, executeSession } from "../src/service/index.ts";
import { runSummaries } from "../src/service/run-summary.ts";
import { orphanedSessionIds } from "../src/service/session-locks.ts";
import type { CheckItemResult } from "../src/service/types.ts";
import { validateUploadPath } from "../src/service/upload-path.ts";
import { applyRegression } from "../src/service/verify.ts";
import { distillFromLog } from "../src/storage/playbook/distill.ts";
import { distillFromHistory } from "../src/storage/playbook/distill-history.ts";
import {
  brokenPlaybooks,
  loadPlaybook,
  loadSite,
  type Playbook,
  savePlaybook,
  userPlaybooksDir,
} from "../src/storage/playbook.ts";
import * as session from "../src/storage/session.ts";
import { inDirectory, readEvents, tmpPath } from "./helpers.ts";

function userFile(path: string, text: string): void {
  const file = join(userPlaybooksDir(), path);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
}

const item = (verdict: CheckItemResult["verdict"], extra: Partial<CheckItemResult> = {}): CheckItemResult => ({
  check: "text:Approved",
  verdict,
  evidence: "",
  deterministic: true,
  ...extra,
});

test("a condition judged again counts by its last verdict, and only a PASS takes back a FAIL", () => {
  const verdicts = (...items: CheckItemResult[]) => latestCheckItems(items).map((i) => i.verdict);
  expect(verdicts(item("FAIL"), item("PASS"))).toEqual(["PASS"]);
  expect(verdicts(item("PASS"), item("FAIL"))).toEqual(["FAIL"]);
  expect(verdicts(item("FAIL"), item("INCONCLUSIVE"))).toEqual(["FAIL"]);
  expect(verdicts(item("FAIL", { step_index: 0 }), item("PASS", { step_index: 1 }))).toEqual(["FAIL", "PASS"]);
  expect(verdicts(item("FAIL"), item("PASS", { check: "text:Other" }))).toEqual(["FAIL", "PASS"]);
});

test("one string or one table in a playbook is a list of one, not dropped", () => {
  userFile(
    "s/one.toml",
    'allowed_domains = "shop.example"\nfacts = "Dates are ISO"\nstop_if = "text:Error"\nsteps = "Look"\n',
  );
  userFile("s/table.toml", '[stop_if]\nwhen = "text:Error"\n[steps]\nwhat = "Look"\n');
  expect(loadPlaybook("s/one")).toMatchObject({
    allowed_domains: ["shop.example"],
    facts: ["Dates are ISO"],
    stop_if: [{ when: ["text:Error"] }],
    steps: ["Look"],
  });
  expect(loadPlaybook("s/table")).toMatchObject({ stop_if: [{ when: ["text:Error"] }], steps: ["Look"] });
});

test("a misspelt mode is refused instead of read as normal", async () => {
  userFile("s/mode.toml", 'mode = "read-only"\nsteps = ["Look"]\n');
  expect(loadPlaybook("s/mode")).toBeNull();
  expect(brokenPlaybooks().join()).toMatch(/mode\.toml \(mode must be "normal" or "read_only", got "read-only"\)/);
  const input = { url: "https://shop.example/", goal: "Look", mode: "readonly" as never };
  expect(() => resolveSessionSpec(input, null, [])).toThrow('mode must be "normal" or "read_only"');
});

test("a malformed viewport leaves the file out with a reason, and is not saved", async () => {
  userFile("shop/_site.toml", 'site = "shop"\nstatus = "approved"\ndomains = ["shop.example"]\nviewport = "1280"\n');
  expect(loadSite("shop")).toBeNull();
  expect(brokenPlaybooks().join()).toMatch(/_site\.toml \(viewport must be formatted as WIDTHxHEIGHT/);
  const save = executePlaybook({
    action: "save",
    target_type: "site",
    scope: "user",
    id: "new",
    spec: { viewport: "9" },
  });
  await expect(save).rejects.toThrow('Cannot save "new": viewport');
  expect(existsSync(join(userPlaybooksDir(), "new/_site.toml"))).toBe(false);
});

test("a file whose id is not its path is reported, and does not stand in for the original", () => {
  userFile("s/orig.toml", 'id = "s/orig"\ntitle = "Original"\nsteps = ["a"]\n');
  userFile("s/zcopy.toml", 'id = "s/orig"\ntitle = "Copy"\nsteps = ["b"]\n');
  expect(loadPlaybook("s/orig")?.title).toBe("Original");
  expect(brokenPlaybooks().join()).toContain('zcopy.toml (id is "s/orig", but the path says "s/zcopy")');
});

const fill = (action: string) => ({ attempt: 1, kind: "fill", action, url: "https://a.example/", page_changed: true });

test("each field label gets its own param, shared by the fill, the title and the conditions", () => {
  const [checkin, checkout, name] = ["チェックイン (YYYY/MM/DD)", "チェックアウト (YYYY/MM/DD)", "氏名"];
  const spec = distillFromHistory({
    id: "s/book",
    title: `Book for {${name}}`,
    startUrl: "https://a.example/",
    history: [fill(checkin), fill(checkout), fill(name)] as never,
    valueLabels: [checkin, checkout, name],
    checkpoints: [{ expect: [`text:{${name}}`], on_fail: "stop" }],
    stop_if: [{ when: [`text:{${name}} is already there`] }],
  });
  expect(spec.step_specs?.map((s) => s.value ?? s.expect)).toEqual([
    "{yyyy_mm_dd}",
    "{yyyy_mm_dd_2}",
    "{value_1}",
    ["text:{value_1}"],
  ]);
  expect(spec.title).toBe("Book for {value_1}");
  expect(spec.stop_if).toEqual([{ when: ["text:{value_1} is already there"] }]);
  expect(Object.keys(spec.params)).toEqual(["yyyy_mm_dd", "yyyy_mm_dd_2", "value_1"]);
});

test("a value label that differs from the page's only in its marks still means the same param", () => {
  const spec = distillFromHistory({
    id: "s/name",
    startUrl: "https://a.example/",
    history: [fill("Full name *")] as never,
    valueLabels: ["Full name"],
  });
  expect(Object.keys(spec.params)).toEqual(["full_name"]);
});

test("a recording gives two fields with the same short name two params", () => {
  const log = join(tmpPath(), "record.jsonl");
  const events = [
    { type: "record_start", url: "https://a.example/" },
    { type: "action", operation: "fill", label: "開始 (date)", value: "1" },
    { type: "action", operation: "fill", label: "終了 (date)", value: "2" },
  ];
  writeFileSync(log, events.map((e) => JSON.stringify(e)).join("\n"));
  expect(Object.keys(distillFromLog({ id: "s/r", logPath: log }).spec.params)).toEqual(["date", "date_2"]);
});

test("a label cut at an emoji, and a DEL character, are saved and read back", () => {
  const spec = distillFromHistory({
    id: "s/emoji",
    title: "a\u007fb",
    startUrl: "https://a.example/",
    history: [{ attempt: 1, kind: "click", action: `${"x".repeat(59)}😀 go`, page_changed: true }] as never,
  });
  const saved = savePlaybook(spec, "user");
  expect(saved.step_specs[0].target).toBe(`${"x".repeat(59)}😀`);
  expect(saved.title).toBe("a\u007fb");
  expect(savePlaybook({ ...spec, title: "half \ud83d" }, "user").title).toBe("half \ufffd");
});

test("a stop rule's typed values are masked in the log", async () => {
  const log = join(tmpPath(), "run.jsonl");
  const recorder = new Recorder(log);
  const page = { url: "https://a.example/", title: "A", text: "Welcome Taro Yamada", actions: [] };
  const browser: Actor = { observe: async () => page as never, fresh: async () => true, act: async () => {} };
  const plan = {
    goal: "Register",
    values: [{ label: "Name", value: "Taro Yamada" }],
    stop_if: [{ when: ["text:Welcome Taro Yamada"], reason: "Taro Yamada is there" }],
  };
  await runAgent(browser, { name: "stub", calls: [], config: () => ({}) } as never, plan, recorder);
  recorder.close();
  const [event] = readEvents(log).filter((e) => e.type === "stop_if");
  expect(event).toMatchObject({ reason: "{Name} is there", matched: ["text:Welcome {Name}"] });
});

test("the reason of a close and a draft's stop rules hold no typed value", async () => {
  const log = join(tmpPath(), "run.jsonl");
  const plan = {
    goal: "Register",
    values: [{ label: "Name", value: "Taro Yamada" }],
    stop_if: [{ when: ["text:Welcome Taro Yamada"] }],
  };
  session.save(
    { engine: "chrome", pid: 999_999_999, profile: "", log, plan, history: [], start_url: "https://a.example/" },
    "mask",
  );
  const saved = await executePlaybook({
    action: "save",
    id: "s/m",
    scope: "user",
    from_session: true,
    session: "mask",
  });
  expect(saved.playbook?.stop_if).toEqual([{ when: ["text:Welcome {name}"] }]);
  await executeSession({ action: "close", session: "mask", reason: "Taro Yamada was registered" });
  expect(readEvents(log).find((e) => e.type === "run_end").reason).toBe("{Name} was registered");
});

test("a check that could not be judged does not hide that it passed before", () => {
  const pb = { id: "s/reg", scope: "user", digest: "d" } as Playbook;
  expect(applyRegression(pb, [item("PASS")])).toBe("NO REGRESSION");
  expect(applyRegression(pb, [item("INCONCLUSIVE")])).toBe("NOT CONFIRMED");
  const failed = item("FAIL");
  expect(applyRegression(pb, [failed])).toBe("REGRESSION");
  expect(failed.regression).toBe("NEW FAIL");
});

test("a number given as a param is text", () => {
  userFile("s/n.toml", 'title = "Order {n}"\nstart_url = "https://a.example/"\nsteps = ["Look"]\n');
  const spec = resolveSessionSpec({ params: { n: 2 as never } }, loadPlaybook("s/n"), []);
  expect(spec.values).toEqual([{ label: "n", value: "2" }]);
});

test("record_start records in the browser asked for", async () => {
  const home = process.env.WIZ_BROWSER_HOME as string;
  mkdirSync(home, { recursive: true });
  const browsers = { manual: { type: "local", ref: "chrome", args: ["--x"] } };
  writeFileSync(join(home, "browsers.json"), JSON.stringify({ browsers }));
  let engine: string | undefined;
  deps.startChrome = async (options) => {
    engine = options?.engine;
    throw new Error("not started");
  };
  enablePersistentMode(true);
  try {
    const input = { action: "record_start", id: "s/r", url: "https://a.example/", browser: "manual" } as const;
    await expect(executePlaybook(input)).rejects.toThrow("not started");
  } finally {
    enablePersistentMode(false);
  }
  expect(engine).toBe("manual");
});

test("a batch session of a dead process is closed, and another process's is left", async () => {
  const script = join(tmpPath(), "worker.mjs");
  const body = `import { writeFileSync } from "node:fs";
    process.on("message", (m) => {
      if (m.shutdown) process.exit(0);
      const state = JSON.stringify({ engine: "chrome", pid: 999999999, profile: "" });
      writeFileSync(process.env.WIZ_BROWSER_HOME + "/state/session-batch-" + process.pid + "-ab-1.json", state);
      process.exit(1);
    });`;
  writeFileSync(script, body);
  session.save({ engine: "chrome", pid: 999_999_999, profile: "" }, `batch-${process.ppid}-ab-1`);
  session.save({ engine: "chrome", pid: 999_999_999, profile: "" }, "batch-999999999-ab-1");
  const worker = sessionWorker({ script });
  await expect(worker.call("browser_playbook", { action: "run_batch" })).rejects.toThrow("process died");
  await worker.close();
  const left = readdirSync(session.home()).filter((name) => name.startsWith("session-batch"));
  expect(left.sort()).toEqual([`session-batch-${process.ppid}-ab-1.json`, "session-batch-999999999-ab-1.json"].sort());
  expect(orphanedSessionIds()).toEqual(["batch-999999999-ab-1"]);
});

test("site memory never leads out of its folder", async () => {
  const auth = join(session.home(), "auth", "work.json");
  mkdirSync(join(auth, ".."), { recursive: true });
  writeFileSync(auth, "{}");
  await executePlaybook({ action: "memory", clear: true, host: "../state/auth/work" });
  expect(readFileSync(auth, "utf8")).toBe("{}");
});

test("every .env* file is refused for upload", async () => {
  await inDirectory(tmpPath(), () => {
    for (const name of [".env", ".envrc", ".env-prod", ".env.local"]) {
      writeFileSync(name, "x");
      expect(() => validateUploadPath(name)).toThrow("Refusing to upload");
    }
  });
});

test("an IPv6 host can be allowed, with or without a port", () => {
  const url = "http://[::1]:3000/";
  for (const rule of ["[::1]:3000", "[::1]", "::1"]) expect(hostAllowed(url, [rule])).toBe(true);
  expect(hostAllowed(url, ["[::1]:4000"])).toBe(false);
  expect(hostAllowed(url, ["[::2]"])).toBe(false);
  expect(hostAllowed("https://a.example/", ["https://a.example"])).toBe(false);
});

test("runs are found by the host with its port, as site memory lists it", () => {
  const root = tmpPath();
  mkdirSync(join(root, "20260101T000000-a"));
  writeFileSync(join(root, "20260101T000000-a/do.jsonl"), '{"type":"run_start","url":"http://localhost:3000/"}\n');
  expect(runSummaries("localhost:3000", root)).toHaveLength(1);
  expect(runSummaries("localhost", root)).toHaveLength(1);
  expect(runSummaries("localhost:4000", root)).toHaveLength(0);
});
