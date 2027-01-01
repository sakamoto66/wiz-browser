/** Regressions found by comparing the code with its documents. No browser and no model calls. */

import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContext } from "playwright-core";
import { expect, test, vi } from "vitest";
import { evaluateAuxChecks } from "../src/agent/aux-check.ts";
import { loadAuxConfig } from "../src/agent/aux-config.ts";
import { findNumericMismatch } from "../src/agent/value-guard.ts";
import { connectCdp } from "../src/browser/connect.ts";
import { DownloadTracker } from "../src/browser/downloads.ts";
import { deps } from "../src/commands/context.ts";
import { checkBrowsers } from "../src/commands/doctor-browser.ts";
import { hostAllowed } from "../src/core/hosts.ts";
import type { Page } from "../src/core/types.ts";
import { projectRoot } from "../src/core/workspace.ts";
import type { LocalDef } from "../src/engines/config.ts";
import { localEngine } from "../src/engines/local.ts";
import { MCP_TOOLS } from "../src/mcp/schemas.ts";
import { executeDo } from "../src/service/do.ts";
import { laterCall } from "../src/service/do-entry.ts";
import { expandPlaybookSteps } from "../src/service/do-receipt.ts";
import { executePlaybook } from "../src/service/playbook.ts";
import { distillRecordedOutput } from "../src/service/playbook-distill.ts";
import { validateUploadPath } from "../src/service/upload-path.ts";
import { SiteMemory } from "../src/storage/memory.ts";
import { stripUrlSecrets } from "../src/storage/playbook/distill-history.ts";
import { requiredParams } from "../src/storage/playbook/format.ts";
import { parseSteps } from "../src/storage/playbook/steps.ts";
import { loadPlaybook, loadSite, type PlaybookSpec, savePlaybook, saveSite } from "../src/storage/playbook.ts";
import { STATE_VERSION } from "../src/storage/state.ts";
import { tmpPath } from "./helpers.ts";

const UNSET = "$" + "{WIZ_TEST_UNSET}";

function playbook(over: Partial<PlaybookSpec> = {}): PlaybookSpec {
  return {
    id: "shop/order",
    title: "Order",
    status: "draft",
    domains: ["shop.example.com"],
    start_url: "https://shop.example.com/",
    mode: "normal",
    facts: [],
    params: {},
    steps: [],
    ...over,
  };
}

function siteProfile() {
  return saveSite(
    {
      site: "shop",
      title: "Shop",
      description: "",
      status: "approved",
      base_url: "https://shop.example.com/",
      domains: ["shop.example.com"],
      pages: [],
      facts: ["Prices include tax."],
    },
    "user",
  );
}

/** Writes a file of the user's folder. */
function userFile(name: string, text: string): void {
  const home = process.env.WIZ_BROWSER_HOME as string;
  const path = join(home, name);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

test("run_batch takes the playbook as `id`, and its schema offers `site`", async () => {
  savePlaybook(playbook(), "user");
  await expect(executePlaybook({ action: "run_batch", id: "shop/order", items: [{}] })).rejects.toThrow(/still draft/);
  const schema = MCP_TOOLS.find((tool) => tool.name === "browser_playbook")?.inputSchema as {
    properties: Record<string, unknown>;
  };
  expect(schema.properties).toHaveProperty("site");
});

test("target_type picks what get, approve and delete act on; without it a bare id may be a site", async () => {
  siteProfile();
  for (const action of ["get", "approve", "delete"] as const) {
    await expect(executePlaybook({ action, id: "shop", target_type: "playbook" })).rejects.toThrow(/not found/i);
  }
  expect(loadSite("shop")).not.toBeNull();
  expect(await executePlaybook({ action: "get", id: "shop", target_type: "site" })).toMatchObject({
    site: { site: "shop" },
  });
  await executePlaybook({ action: "delete", id: "shop" });
  expect(loadSite("shop")).toBeNull();
});

test("a saved login that does not exist is refused before a browser starts", async () => {
  vi.stubEnv("TYPESAFE_API_KEY", "test"); // Only its presence is checked here.
  const start = vi.fn();
  deps.startChrome = start;
  await expect(executeDo({ goal: "g", url: "https://shop.example.com/", auth: "nobody" })).rejects.toThrow(
    'Saved login not found: "nobody"',
  );
  expect(start).not.toHaveBeenCalled();
});

test("a file inside the folder may start with two dots; one outside is still refused", () => {
  const root = tmpPath();
  const cwd = join(root, "work");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "..notes.txt"), "x");
  writeFileSync(join(root, "out.txt"), "x");
  expect(validateUploadPath("..notes.txt", cwd)).toMatch(/\.\.notes\.txt$/);
  expect(() => validateUploadPath("../out.txt", cwd)).toThrow(/inside the current working directory/);
});

test("a recorded draft that cannot be saved says why", () => {
  const log = join(tmpPath(), "record.jsonl");
  const line = (event: object) => JSON.stringify(event);
  writeFileSync(
    log,
    `${line({ type: "record_start", url: "http://localhost:3000/" })}\n${line({ type: "action", operation: "click", label: "Save", region: "main", url: "http://localhost:3000/" })}\n`,
  );
  const result = distillRecordedOutput(
    "app/save",
    log,
    { action: 1 },
    { action: "record_stop", scope: "user", start_url: "http://localhost:3000/" },
    true,
  );
  expect(result.saved).toBeUndefined();
  expect(result.save_error).toMatch(/cannot be saved with scope "user"/);
});

async function auxVerdicts(claims: string[], results: object[]) {
  const reply = { choices: [{ message: { content: JSON.stringify({ results }) } }] };
  userFile(
    "aux.json",
    JSON.stringify({ models: { m: { protocol: "openai-chat", url: "https://aux.example/v1/chat", model: "x" } } }),
  );
  const out = await evaluateAuxChecks(
    { url: "https://shop.example.com/", title: "", text: "Total 500", actions: [] } as unknown as Page,
    claims,
    { event() {}, call() {} } as never,
    { aux: "m", fetchFn: (async () => new Response(JSON.stringify(reply))) as typeof fetch },
  );
  return out.map((row) => row.verdict);
}

test("an aux verdict belongs to the claim its row names, whatever the order", async () => {
  const claims = ["Total is 100", "Total is 500"];
  const no = { claim: "Total is 100", verdict: "FAIL" };
  const yes = { claim: "Total is 500", verdict: "PASS" };
  expect(await auxVerdicts(claims, [yes, no])).toEqual(["FAIL", "PASS"]);
  expect(await auxVerdicts(claims, [{ ...yes, claim: "2. Total is 500" }, no])).toEqual(["FAIL", "PASS"]);
  // A row that names no claim is taken by position; a row that names another claim is not.
  expect(await auxVerdicts(claims, [{ verdict: "FAIL" }, { verdict: "PASS" }])).toEqual(["FAIL", "PASS"]);
  expect(await auxVerdicts(claims, [yes])).toEqual(["INCONCLUSIVE", "PASS"]);
});

test("a broken settings file is reported without the text around the error", () => {
  userFile("aux.json", '{"models": {"m": {"api_key": sk-SECRET-123}}}');
  let message = "";
  try {
    loadAuxConfig();
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toContain("is not valid JSON: Unexpected token");
  expect(message).not.toContain("sk-S");
  userFile("browsers.json", '{"browsers": {"r": {"headers": {"X-Key": sk-SECRET-123}}}}');
  expect(checkBrowsers()).toMatchObject({ status: "FAIL", detail: expect.not.stringContaining("sk-S") });
});

test("a draft keeps no user name or password of an address", () => {
  const { cleanUrl, domains } = stripUrlSecrets("https://alice:pw@shop.example.com/app?x=1");
  expect(cleanUrl).toBe("https://shop.example.com/app?x=1");
  expect(domains).toEqual(["shop.example.com"]);
});

test("a parameter whose name is not a bare TOML key survives saving", () => {
  const params = { "first name": "Given name", "a.b": "Dotted", plain: "Plain" };
  const saved = savePlaybook(playbook({ params }), "user");
  expect(saved.params).toEqual(params);
  expect(readFileSync(saved.path, "utf8")).toContain("\nplain = "); // Bare keys stay as they were.
  expect(loadPlaybook("shop/order")?.params).toEqual(params);
});

test("a step value may be written as a number, and role and within take parameters", () => {
  const [step] = parseSteps([{ action: "fill", target: "Quantity", value: 3, role: "{kind}", within: "{area}" }]);
  expect(step).toMatchObject({ value: "3" });
  const saved = savePlaybook(playbook({ step_specs: [step] }), "user");
  expect(requiredParams(saved).sort()).toEqual(["area", "kind"]);
  expect(expandPlaybookSteps(saved, { kind: "textbox", area: "Cart" })?.[0]).toMatchObject({
    role: "textbox",
    within: "Cart",
  });
});

test("an unreadable memory file does not hide the others, and clearing removes it too", () => {
  const dir = tmpPath();
  writeFileSync(join(dir, "broken.json"), '{"host":');
  writeFileSync(join(dir, "ok.json"), JSON.stringify({ host: "ok", pages: {} }));
  const memory = new SiteMemory(dir);
  expect(memory.hosts().map((h) => h.host)).toEqual(["ok"]);
  expect(memory.forget(null)).toBe(2);
  expect(readdirSync(dir)).toEqual([]);
});

test("a full-width amount on the page is compared with the planned one", () => {
  const page = (text: string) => ({ url: "", title: "", text, actions: [] }) as unknown as Page;
  const plan = [{ label: "合計", value: "1200" }];
  for (const shown of ["１，９９９円", "￥1,999"]) {
    expect(findNumericMismatch(page(`合計: ${shown}`), plan)).toMatchObject({ label: "合計", shown });
  }
  expect(findNumericMismatch(page("合計: １，２００円"), plan)).toBeNull();
});

test("a rule with the default port matches an address that leaves it out", () => {
  expect(hostAllowed("https://shop.test/", ["shop.test:443"])).toBe(true);
  expect(hostAllowed("http://shop.test/", ["shop.test:80"])).toBe(true);
  expect(hostAllowed("http://shop.test/", ["shop.test:443"])).toBe(false);
});

/** A context whose one page announces downloads, saved by the given functions. */
function downloads(...saves: ((target: string) => Promise<void>)[]) {
  const page = new EventEmitter();
  const context = Object.assign(new EventEmitter(), { pages: () => [page] });
  const dir = tmpPath();
  const tracker = new DownloadTracker(dir);
  tracker.allow(context as unknown as BrowserContext);
  for (const saveAs of saves) page.emit("download", { suggestedFilename: () => "report.txt", saveAs });
  return { dir, tracker };
}

test("two downloads of one name at once are both kept", async () => {
  const slow = (text: string) => async (target: string) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    writeFileSync(target, text);
  };
  const { dir, tracker } = downloads(slow("first"), slow("second"));
  await tracker.collect();
  expect(readFileSync(join(dir, "report.txt"), "utf8")).toBe("first");
  expect(readFileSync(join(dir, "report (1).txt"), "utf8")).toBe("second");
  expect(tracker.take().map((d) => d.name)).toEqual(["report.txt", "report (1).txt"]);
});

test("a download that fails is reported with the reason", async () => {
  const { tracker } = downloads(async () => {
    throw new Error("canceled\nlog");
  });
  await tracker.collect();
  expect(tracker.take()).toEqual([{ name: "report.txt", bytes: 0, error: "canceled" }]);
});

test("a failed connection does not repeat the address", async () => {
  const error = await connectCdp({ url: "http://127.0.0.1:1/?token=SECRET", headers: {}, timeout: 2000 }).then(
    () => null,
    (e: Error) => e,
  );
  expect(error?.message).toContain("connectOverCDP");
  expect(`${error?.message}${error?.stack}`).not.toContain("SECRET");
});

test("a browser is ended even when a variable of its definition is no longer set", async () => {
  const child = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
  const ended = new Promise((resolve) => child.once("exit", resolve));
  try {
    const def: LocalDef = { type: "local", command: "sleep", args: ["300"], url: `http://127.0.0.1:9/${UNSET}` };
    await localEngine("own", def).stop({ pid: child.pid, port: 9, profile: "", saved_profile: "p" } as never);
    await ended;
    expect(child.signalCode).toBe("SIGTERM");
  } finally {
    child.kill("SIGKILL");
  }
});

test("a missing command is named as the definition writes it", async () => {
  vi.stubEnv("WIZ_TEST_DIR", "/secret-place");
  const command = "$" + "{WIZ_TEST_DIR}/browser";
  const start = localEngine("own", { type: "local", command }).start({
    headed: false,
    profile: null,
    startupMs: 100,
  } as never);
  await expect(start).rejects.toThrow(`${command} was not found on PATH`);
});

test("doctor sees an unset variable in every field that is expanded", () => {
  const session = (create: object, end: object) => ({
    type: "remote",
    session: {
      create: { url: "https://api.example/new", ...create },
      url_from: "u",
      id_from: "i",
      delete: { url: "https://api.example/{session_id}", ...end },
    },
  });
  const browsers = {
    localurl: { type: "local", command: "sh", url: `http://127.0.0.1:9/${UNSET}` },
    headless: { type: "local", command: "sh", headless: { args: [UNSET] } },
    stop: { type: "local", command: "sh", stop: { command: "sh", args: [UNSET] } },
    based: { type: "local", ref: "chrome", profile: { args: [UNSET] } },
    tmpdir: { type: "remote", url: "http://127.0.0.1:9/", remote_tmp_dir: UNSET },
    created: session({ headers: { "X-Key": UNSET } }, {}),
    deleted: session({}, { headers: { "X-Key": UNSET } }),
  };
  userFile("browsers.json", JSON.stringify({ browsers }));
  expect(existsSync(join(process.env.WIZ_BROWSER_HOME as string, "browsers.json"))).toBe(true);
  const { status, detail } = checkBrowsers();
  expect(status).toBe("WARN");
  for (const name of Object.keys(browsers)) expect(detail).toContain(`${name}: The environment variable`);
});

test("after an uncertain change a session goes on only with a restart", () => {
  const state = () => ({
    state_version: STATE_VERSION,
    max_attempts: 3,
    plan: { goal: "g", values: [], attempt: 2, uncertain_attempt: 2 },
  });
  for (const input of [{ note: "go on" }, { values: { Name: "Aoi" } }, { human_done: true }]) {
    expect(() => laterCall(state(), { session: "s", ...input })).toThrow(/may or may not have happened/);
  }
  const restarted = laterCall(state(), { session: "s", restart: true });
  expect(restarted.plan.attempt).toBe(3);
  expect(() => laterCall(restarted, { session: "s", note: "go on" })).not.toThrow();
});

/** A project folder holding browsers.json at `dir`. */
function projectAt(dir: string): string {
  const folder = join(dir, ".wiz-browser");
  mkdirSync(folder, { recursive: true });
  return folder;
}

test("outside the home directory, a project folder is looked for up to the git root only", () => {
  const above = realpathSync(tmpPath());
  vi.stubEnv("HOME", realpathSync(tmpPath()));
  projectAt(above);
  const plain = join(above, "plain", "sub");
  const repo = join(above, "repo");
  mkdirSync(plain, { recursive: true });
  mkdirSync(join(repo, "a", "b"), { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  expect(projectRoot(plain)).toBeNull(); // Anyone may have put the folder above it.
  expect(projectRoot(join(repo, "a", "b"))).toBeNull();
  const own = projectAt(repo);
  expect(projectRoot(join(repo, "a", "b"))).toBe(own);
  expect(projectRoot(above)).toBe(join(above, ".wiz-browser")); // The working directory itself is the user's choice.
});

test("below the home directory, a project folder is found without git, and the search ends before home", () => {
  const home = realpathSync(tmpPath());
  vi.stubEnv("HOME", home);
  vi.stubEnv("WIZ_BROWSER_HOME", join(home, "elsewhere"));
  projectAt(home);
  const deep = join(home, "work", "a");
  mkdirSync(deep, { recursive: true });
  expect(projectRoot(deep)).toBeNull();
  const own = projectAt(join(home, "work"));
  expect(projectRoot(deep)).toBe(own);
});
