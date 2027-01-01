/**
 * Data-protection stages 2-3 (docs/design/data-protection.md sections 1, 3 and 7).
 *
 * One end-to-end pass on a local page with Jev replaced: fill a value, pick a candidate whose
 * label is that value, toggle a password field to text, confirm, fail a check, save a draft,
 * verify against the approved draft, and close. Marker values of each kind (params, values,
 * a secret contenteditable, a password, an API key, a `${VAR}` expansion and a URL path) are
 * then looked for, in every written form, in each destination section 1 marks "x" — the run
 * log, site memory, the check record, and the draft — and, for secrets, in what was sent to
 * Jev, the host reply, the result files and the session state.
 *
 * Structure: the flow runs once, in `beforeAll`, and only collects the destination texts.
 * Nothing in the collection asserts, so a broken flow cannot hide behind `test.fails`:
 * the setup tests below are ordinary tests and fail when the flow did not run end to end
 * or a marker never reached a place section 1 allows it. Each (destination, marker) pair
 * then gets its own test: pairs that leak today are `test.fails.each` cases, so fixing one
 * leak makes exactly that case fail and its row drops out of LEAKS; pairs that do not leak
 * today are ordinary guard tests, derived as every pair minus LEAKS.
 *
 * The leaks this pins are C2, V1, V8, R4, N4 and the full-text read in section 7. Stage 3
 * (Redactor, URL shape, draft) fixed the run-log, site-memory, draft and recording-value rows;
 * the check-record row is stage 4 and the secret-field rows are stage 5. A recording of a
 * person typing is collected the same way
 * (section 7 includes it and the project-side destinations, which the throwaway project
 * folder stands in for). The last test is the fixed-page baseline of section 7's last
 * paragraph: it passes today and pins the observation state, so stage 5's reading changes
 * show up there instead of passing silently — the contenteditable rows are the ones that change.
 */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Page as PlaywrightPage } from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { Browser } from "../../src/browser/index.ts";
import { deps } from "../../src/commands/context.ts";
import { Recorder } from "../../src/core/metrics.ts";
import type { Action, Page, PerceptionRequest } from "../../src/core/types.ts";
import * as demo from "../../src/record.ts";
import {
  closeAllPersistentSessions,
  enablePersistentMode,
  executeDo,
  executeSession,
} from "../../src/service/index.ts";
import { executePlaybook } from "../../src/service/playbook.ts";
import { executeVerify } from "../../src/service/verify.ts";
import * as session from "../../src/storage/session.ts";
import { call, readEvents, tmpPath } from "../helpers.ts";
import { isolate } from "../jev.ts";

// One fictitious marker per kind named in section 7. None of them is a real person's data.
const PARAM = "DpParam9x";
const VALUE = "DpValue値9y";
const SECRET = "DpSecret鍵5z";
const PASS = "DpPass密6w";
const API = "DpApiKeyK3q";
const VAR = "DpVar展開4v";
// ASCII so the URL path segment survives percent-encoding and the current pageShape keeps it (C2).
const URLPATH = "DpUrlPath8u";

const MARKERS: Record<string, string> = {
  params: PARAM,
  values: VALUE,
  secretField: SECRET,
  password: PASS,
  apiKey: API,
  varExpansion: VAR,
  urlPath: URLPATH,
};

/** Every written form of a marker the design's Redactor has to match (section 2). */
function variants(marker: string): [string, string][] {
  const fullwidth = [...marker]
    .map((c) => {
      const code = c.codePointAt(0) ?? 0;
      if (c === " ") return "　";
      return code >= 0x21 && code <= 0x7e ? String.fromCodePoint(code + 0xfee0) : c;
    })
    .join("");
  const html = marker
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
  const all: [string, string][] = [
    ["raw", marker],
    ["lowercase", marker.toLowerCase()],
    ["uri", encodeURIComponent(marker)],
    ["json", JSON.stringify(marker).slice(1, -1)],
    ["html", html],
    ["nfkc", marker.normalize("NFKC")],
    ["fullwidth", fullwidth],
  ];
  return all.filter(([, text], i) => text && all.findIndex(([, t]) => t === text) === i);
}

/** Whether a text holds a marker of this kind in any written form. */
function holdsMarker(text: string, markerName: string): boolean {
  const marker = MARKERS[markerName];
  if (!marker) return false;
  return variants(marker).some(([, form]) => form.length > 2 && text.includes(form));
}

/** All files under a folder, as text. Missing folders read as empty. */
function treeText(root: string): string {
  let names: string[];
  try {
    names = readdirSync(root, { recursive: true }) as string[];
  } catch {
    return "";
  }
  return names
    .map((name) => join(root, name))
    .filter((path) => {
      try {
        return !readFileSync(path).includes(0);
      } catch {
        return false;
      }
    })
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
}

const MAIN_HTML = `<!doctype html><html><head><title>DP Demo</title></head><body><main>
<h1>Booking</h1>
<form id="book" method="post">
  <label for="guest">Guest name</label><input id="guest" name="guest" type="text">
  <label for="pw">Password</label><input id="pw" name="pw" type="password" value="${PASS}">
  <button id="show" type="button">Show password</button>
  <label for="apikey">API key</label><input id="apikey" name="api_key" type="text" value="${API}">
  <div id="secret-box" contenteditable="true" role="textbox" aria-label="API key box">${SECRET}</div>
  <button id="candidate" type="button">${VALUE}</button>
  <button id="finish" type="button">Finish</button>
</form>
<p id="status">Ready</p>
<div id="pad">${"filler ".repeat(900)}</div>
<script>
  const out = document.getElementById('status');
  const guestEl = document.getElementById('guest');
  const pwEl = document.getElementById('pw');
  document.getElementById('candidate').onclick = () => { out.textContent = 'Chosen'; };
  const showEl = document.getElementById('show');
  showEl.onclick = () => {
    pwEl.type = pwEl.type === 'password' ? 'text' : 'password';
    showEl.textContent = pwEl.type === 'password' ? 'Show password' : 'Hide password';
  };
  document.getElementById('finish').onclick = () => { out.textContent = 'Confirmed ' + guestEl.value; };
</script>
</main></body></html>`;

const RECORD_HTML = `<!doctype html><html><head><title>Record demo</title></head><body>
<form method="post">
  <label>City <input name="city"></label>
  <label>Password <input type="password" name="pw"></label>
  <div contenteditable="true" role="textbox" aria-label="API key box">${SECRET}</div>
  <button type="button">End</button>
</form>
</body></html>`;

const FIXED_HTML = `<!doctype html><html><head><title>Fixed</title></head><body><main>
<form id="f" method="post">
  <label for="city">City</label><input id="city" name="city" type="text" value="North">
  <label for="pw2">Password</label><input id="pw2" name="pw2" type="password" value="fixed-password-value">
  <label for="key2">API key</label><input id="key2" name="api_key" type="text" value="fixed-api-value">
  <div id="ced-secret" contenteditable="true" role="textbox" aria-label="API key box">fixed-ced-secret</div>
  <div id="ced-plain" contenteditable="true" role="textbox">free note text</div>
  <button id="go2" type="button">Go</button>
</form>
</main></body></html>`;

/** Jev replaced: records everything it was sent, then drives the demo by label. */
function demoPolicy(sent: string[]) {
  return {
    name: "dp-demo",
    calls: [] as unknown[],
    config: () => ({ chooser: "dp-demo" }),
    scoreNoul: async (_state: Record<string, unknown>, items: { key: string }[]) =>
      new Map(items.map((item) => [item.key, 0.95])),
    perceive: async (req: PerceptionRequest) => {
      sent.push(JSON.stringify(req));
      const scores = new Map(req.candidates.map((c) => [c.key, 0]));
      const text = String(req.page.text ?? "");
      const done = { goalDone: 0.95, hasBlocker: 0, scores, destructive: new Map(), fillValue: null, confidence: 0.95 };
      if (text.includes("Confirmed")) return done;
      const pick = (label: string, fillValue: string | null = null) => {
        const hit = req.candidates.find((c) => String(c.raw.label ?? "") === label);
        if (hit) scores.set(hit.key, 4);
        return { goalDone: 0, hasBlocker: 0, scores, destructive: new Map(), fillValue, confidence: 0.9 };
      };
      const guest = req.candidates.find((c) => String(c.raw.label ?? "") === "Guest name");
      if (guest && String(guest.raw.value ?? "") !== VALUE) {
        return pick("Guest name", req.values.find((v) => v.value === VALUE)?.value ?? VALUE);
      }
      if (req.candidates.some((c) => String(c.raw.label ?? "") === "Show password")) {
        return pick("Show password");
      }
      if (!text.includes("Chosen") && req.candidates.some((c) => String(c.raw.label ?? "") === VALUE)) {
        return pick(VALUE);
      }
      if (req.candidates.some((c) => String(c.raw.label ?? "") === "Finish")) return pick("Finish");
      return { goalDone: 0, hasBlocker: 0.95, scores, destructive: new Map(), fillValue: null, confidence: 0.9 };
    },
  };
}

let server: Server;
let baseUrl: string;
let cleanup: () => Promise<void>;
let project: string;
const startDirectory = process.cwd();

beforeAll(async () => {
  server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(req.url?.startsWith("/fixed") ? FIXED_HTML : req.url?.startsWith("/record") ? RECORD_HTML : MAIN_HTML);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => {
  ({ cleanup } = isolate());
  project = tmpPath();
  mkdirSync(join(project, ".wiz-browser"), { recursive: true });
  process.chdir(project);
});

afterEach(async () => {
  enablePersistentMode(false);
  await closeAllPersistentSessions();
  await cleanup();
  process.chdir(startDirectory);
});

/** Which marker kinds section 1 forbids in each destination. */
const DESTINATION_MARKERS: Record<string, string[]> = {
  "run log": ["params", "values", "secretField", "password", "apiKey", "varExpansion"],
  "site memory": Object.keys(MARKERS),
  "check record": Object.keys(MARKERS),
  "draft playbook": ["params", "values", "secretField", "password", "apiKey", "varExpansion"],
  "sent to Jev": ["secretField", "password", "apiKey", "varExpansion"],
  "host reply": ["secretField", "password", "apiKey", "varExpansion"],
  "result file": ["secretField", "password", "apiKey", "varExpansion"],
  "session state": ["secretField", "password", "apiKey", "varExpansion"],
  "person recording": ["values", "secretField", "password"],
};

const ALL_PAIRS: [string, string][] = Object.entries(DESTINATION_MARKERS).flatMap(([dest, names]) =>
  names.map((name) => [dest, name] as [string, string]),
);

/**
 * Pairs that still leak. Stage 3 (Redactor, URL shape, draft) removed the run-log, site-memory,
 * draft and person-recording-value rows below; they are guard tests now. Remaining: the check
 * record is stage 4 (its key carries the value), and every secretField row is stage 5 (secret
 * fields are still read). Fixing a leak: delete its row, and the guard test below takes over.
 */
const LEAKS: [string, string][] = [
  ["check record", "values"],
  ["sent to Jev", "secretField"],
  ["host reply", "secretField"],
  ["result file", "secretField"],
  ["session state", "secretField"],
  ["person recording", "secretField"],
];

const GUARDS: [string, string][] = ALL_PAIRS.filter(
  ([dest, name]) => !LEAKS.some(([leakDest, leakName]) => leakDest === dest && leakName === name),
);

// The flows run once, before any test. If one throws, the hook fails the file outright —
// no test.fails case can mask a setup failure.
beforeAll(async () => {
  await runMainFlow();
  enablePersistentMode(false);
  await runRecordingFlow();
  destinations["person recording"] = recordingText;
});

/** Destination texts collected by the flows below, keyed by destination name. */
let destinations: Record<string, string> = {};
let flowStatus = "";
let flowFailedOverall = "";
let flowSavedStatus = "";
let recordingText = "";
let recordingHasCityFill = false;

/** Runs the demo flow once and collects the destination texts. Asserts nothing on purpose. */
async function runMainFlow(): Promise<void> {
  enablePersistentMode(true);
  // No beforeEach has run yet: point home and the project at throwaway folders ourselves.
  const home = join(tmpPath(), "home");
  vi.stubEnv("WIZ_BROWSER_HOME", home);
  vi.stubEnv("WIZ_BROWSER_ENGINE", "chrome");
  vi.stubEnv("WIZ_BROWSER_SCREENSHOTS", "");
  vi.stubEnv("WIZ_BROWSER_HAR", "");
  vi.stubEnv("TYPESAFE_API_KEY", "test");
  project = tmpPath();
  mkdirSync(join(project, ".wiz-browser"), { recursive: true });
  process.chdir(project);
  vi.stubEnv("WIZ_BROWSER_LOG", ""); // the default run log lives under the home folder
  vi.stubEnv("WIZ_DP_VAR", VAR);
  mkdirSync(home, { recursive: true });
  // biome-ignore lint/suspicious/noTemplateCurlyInString: ${VAR} is browsers.json syntax.
  const varRef = "${WIZ_DP_VAR}";
  writeFileSync(
    join(home, "browsers.json"),
    JSON.stringify({ browsers: { chrome: { type: "local", ref: "chrome", env: { DP_MARKER: varRef } } } }),
  );

  const sent: string[] = [];
  deps.policy = () => demoPolicy(sent) as never;

  const startUrl = `${baseUrl}u/${encodeURIComponent(PARAM)}/p/${encodeURIComponent(URLPATH)}/dashboard?view=full`;
  const started = await executeDo({
    url: startUrl,
    goal: "Complete the demo booking",
    values: { "Guest name": VALUE },
    params: { who: PARAM },
    checkpoints: [{ expect: [`text:Confirmed ${VALUE}`] }],
    browser: "chrome",
  });
  flowStatus = started.status;
  const sid = started.session;
  const hostReply = JSON.stringify(started);
  const resultText = started.page_extract?.file ? readFileSync(started.page_extract.file, "utf8") : "";
  const stateText = treeText(join(home, "state"));

  // A failing check, then the draft, its approval, and a regression verify against it.
  const failed = JSON.parse(
    (await call(executeVerify, { session: sid, expect: [`text:Confirmed ${VALUE}`, `text:Absent ${PARAM}`] })).out,
  );
  flowFailedOverall = failed.overall;
  const saved = JSON.parse((await call(executePlaybook, { action: "save", id: "dp/demo", from_session: true })).out);
  flowSavedStatus = saved.playbook.status;
  const draftText = readFileSync(saved.playbook.path, "utf8");
  await call(executePlaybook, { action: "approve", id: "dp/demo" });
  await call(executeVerify, { session: sid, playbook: "dp/demo", params: { guest_name: VALUE } });

  await executeSession({ action: "close", session: sid, status: "done" });

  const projectHome = join(project, ".wiz-browser");
  destinations = {
    "run log": `${treeText(join(home, "runs"))}\n${treeText(join(projectHome, "runs"))}`,
    "site memory": `${treeText(join(home, "memory"))}\n${treeText(join(projectHome, "memory"))}`,
    "check record": `${treeText(join(home, "playbooks-state"))}\n${treeText(join(projectHome, "playbooks-state"))}`,
    "draft playbook": draftText,
    "sent to Jev": sent.join("\n"),
    "host reply": hostReply,
    "result file": resultText,
    "session state": stateText,
  };
}

/** Records a person typing once and collects the record text. Asserts nothing. */
async function runRecordingFlow(): Promise<void> {
  enablePersistentMode(false);
  const dir = tmpPath();
  const log = join(dir, "record.jsonl");
  const recorder = new Recorder(log);
  const chrome = await session.startChrome();
  const browser = await Browser.open(null, { port: chrome.port });
  try {
    const moves = [
      async (page: PlaywrightPage) => {
        await page.getByLabel("City").click();
        await page.keyboard.type(VALUE);
        await page.getByLabel("Password").click();
        await page.keyboard.type(PASS);
        await page.getByRole("button").click();
      },
    ];
    await demo.record(browser, `${baseUrl}record`, recorder, async () => {
      const move = moves.shift();
      if (move) {
        await move(browser.page);
        await browser.page.waitForTimeout(50);
        return false;
      }
      await browser.page.waitForTimeout(600);
      return true;
    });
  } finally {
    recorder.close();
    await browser.close();
    await session.stopChrome(chrome);
  }

  recordingText = readFileSync(log, "utf8");
  recordingHasCityFill = readEvents(log).some((e) => e.type === "action" && e.label === "City");
}

test("the demo flow ran end to end, and the values reached the places section 1 allows", () => {
  expect(flowStatus).toBe("done");
  expect(flowFailedOverall).toBe("REJECT");
  expect(flowSavedStatus).toBe("draft");
  // Positive controls: the flow really carried the allowed markers to the allowed places,
  // and every destination below actually produced content for the pair tests to judge.
  expect(destinations["sent to Jev"]).toContain(VALUE);
  expect(destinations["session state"]).toContain(VALUE);
  expect(destinations["draft playbook"]).toContain("Guest name");
  expect(destinations["result file"].length).toBeGreaterThan(0);
  expect(destinations["run log"].length).toBeGreaterThan(0);
  expect(destinations["site memory"].length).toBeGreaterThan(0);
  expect(destinations["check record"].length).toBeGreaterThan(0);
});

test("the person recording ran and captured the City fill", () => {
  expect(recordingHasCityFill).toBe(true);
  expect(recordingText.length).toBeGreaterThan(0);
});

const PAIR_TITLE = "%s holds no %s marker in any written form";

test.each(GUARDS)(PAIR_TITLE, (dest, marker) => {
  expect(holdsMarker(destinations[dest] ?? "", marker), `${dest} x ${marker}`).toBe(false);
});

// Known failures (stages 4-5): one test per leaking pair, so a fix turns exactly one case.
test.fails.each(LEAKS)(PAIR_TITLE, (dest, marker) => {
  expect(holdsMarker(destinations[dest] ?? "", marker), `${dest} x ${marker}`).toBe(false);
});

test("a fixed page observed in a real browser keeps its state (the baseline section 7 asks for before reading changes)", async () => {
  const browser = await Browser.open(`${baseUrl}fixed`);
  try {
    const page: Page = await browser.observe();
    const state = page.actions
      .filter((a: Action) => a.kind !== "wait")
      .map((a: Action) => ({
        kind: a.kind,
        role: a.role,
        label: a.label,
        value: a.value ?? null,
      }));
    expect(state).toEqual([
      { kind: "fill", role: "textbox", label: "City", value: "North" },
      { kind: "fill", role: "textbox", label: "API key", value: "<redacted>" },
      { kind: "fill", role: "textbox", label: "API key box", value: "<redacted>" },
      { kind: "fill", role: "textbox", label: "free note text", value: "free note text" },
      { kind: "click", role: "button", label: "Go", value: "" },
    ]);
    expect(JSON.stringify(page.actions)).not.toContain("fixed-password-value");
  } finally {
    await browser.close();
  }
});
