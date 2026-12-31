/** Regressions found in round 3 of the fourth audit by following the documented workflows, on real Chrome with Jev stubbed. */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  closeAllPersistentSessions,
  enablePersistentMode,
  executeDo,
  executePlaybook,
} from "../../src/service/index.ts";
import { inDirectory, tmpPath } from "../helpers.ts";
import { isolate, type Move, ScriptedJev } from "../jev.ts";

const show = (word: string) => `<button onclick="o.textContent='${word} shown'">${word}</button>`;
const PAGES: Record<string, string> = {
  "/tabs": `<title>Tabs</title>${show("One")}${show("Two")}${show("Three")}<p id="o">None</p>`,
  "/form": `<title>Form</title><form action="/sent"><label>Name <input name="name"></label><button>Search</button></form>`,
  "/sent": "<title>Sent</title><p>Results</p>",
  "/files": `<title>Files</title><a href="/a.csv" download>Get CSV</a>`,
};
const DONE: Move = ["DONE", null, null];
const press = (label: string): Move => ["CLICK", label, null];

let cleanup: () => Promise<void>;
let server: Server;
let base: string;

beforeEach(async () => {
  ({ cleanup } = isolate());
  // Each session its own log, as in normal use.
  vi.stubEnv("WIZ_BROWSER_LOG", "");
  enablePersistentMode(true);
  server = createServer((request, response) => {
    const path = String(request.url).split("?")[0];
    if (path === "/a.csv") return response.setHeader("content-type", "text/csv").end("a,b\n");
    return response.setHeader("content-type", "text/html").end(PAGES[path] ?? "<title>None</title>");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await closeAllPersistentSessions();
  enablePersistentMode(false);
  await cleanup();
  server.closeAllConnections();
  server.close();
});

const run = (input: Parameters<typeof executeDo>[0], ...moves: Move[]) => {
  ScriptedJev.moves = moves;
  return executeDo({ session: "s", ...input });
};

test("new checkpoints after check_failed decide the result alone, and a new goal starts without the old verdict", async () => {
  const strict = [{ expect: ["text:Nine shown"], on_fail: "stop" as const }];
  const first = await run({ url: `${base}/tabs`, goal: "Show one", checkpoints: strict }, press("One"), DONE);
  expect(first).toMatchObject({ status: "check_failed", verified: false });
  const second = await run({ checkpoints: [{ expect: ["text:One shown"] }] }, DONE);
  expect(second).toMatchObject({ status: "done", verified: true, checks: [{ check: "text:One shown" }] });
  const third = await run({ goal: "Show nine" }, ["BLOCKED", null, null]);
  expect(third.status).toBe("blocked");
  expect(third.verified).toBeUndefined();
});

test("a stop rule taken back leaves no verdict behind", async () => {
  const rule = { when: ["number:Zip>1"], on_inconclusive: "stop" as const };
  const first = await run({ url: `${base}/tabs`, goal: "Show two", stop_if: [rule] });
  expect(first.status).toBe("check_inconclusive");
  const second = await run({ stop_if: [], checkpoints: [{ expect: ["text:Two shown"] }] }, press("Two"), DONE);
  expect(second).toMatchObject({ status: "done", verified: true });
});

test("new phases replace the earlier ones with their stop rules, verdicts and warnings", async () => {
  const first = await run(
    {
      url: `${base}/tabs`,
      stop_if: ["text:Zero shown"],
      phases: [
        {
          goal: "Show one",
          checkpoints: [{ expect: ["text:Nine shown"], on_fail: "warn" }],
          stop_if: [{ when: ["text:Two shown"], reason: "two" }],
        },
        { goal: "Show two" },
      ],
    },
    press("One"),
    DONE,
    press("Two"),
  );
  expect(first).toMatchObject({ status: "stopped", stopped_by: { reason: "two" } });
  const phases = [{ goal: "Show three", checkpoints: [{ expect: ["text:Three shown"] }] }];
  const second = await run({ phases }, press("Three"), DONE, DONE);
  expect(second).toMatchObject({ status: "done", verified: true, checks: [{ check: "text:Three shown" }] });
  // The session's own rule still holds.
  const third = await run({ phases, stop_if: ["text:Three shown"] });
  expect(third.status).toBe("stopped");
});

test("a draft from a session opens the page the host opened later", async () => {
  await run({ url: `${base}/tabs`, goal: "Show one" }, press("One"), DONE);
  await run(
    { url: `${base}/form`, goal: "Search", values: { Name: "Taro" }, checkpoints: [{ expect: ["title:Sent"] }] },
    ["TYPE_TEXT", "Name", "Name"],
    press("Search"),
    DONE,
  );
  await inDirectory(tmpPath(), async () => {
    const saved = await executePlaybook({ action: "save", id: "s/two", from_session: true, session: "s" });
    expect(saved.playbook?.steps).toEqual([
      'Click "One"',
      `Navigate to ${base}/form`,
      'Fill "Name" with {name}',
      'Click "Search"',
      "Checkpoint title:Sent",
    ]);
    const trial = await run({ session: "t", playbook: "s/two", params: { name: "Jiro" }, allow_draft: true });
    expect(trial).toMatchObject({ status: "done", verified: true });
  });
});

test("a draft from a session with phases keeps the checkpoints that held, and can be approved", async () => {
  const phases = [{ goal: "Type" }, { goal: "Search", checkpoints: [{ expect: ["title:Sent"] }] }];
  const moves: Move[] = [["TYPE_TEXT", "Name", "Name"], DONE, press("Search"), DONE, DONE];
  const done = await run({ url: `${base}/form`, phases, values: { Name: "Taro" } }, ...moves);
  expect(done.status).toBe("done");
  await inDirectory(tmpPath(), async () => {
    await executePlaybook({ action: "save", id: "s/ph", from_session: true, session: "s" });
    const approved = await executePlaybook({ action: "approve", id: "s/ph" });
    expect(approved.playbook?.steps.at(-1)).toBe("Checkpoint title:Sent");
  });
});

test("a draft of a download, from the session or its log, presses the link", async () => {
  const input = { goal: "Get the CSV", download_dir: tmpPath(), checkpoints: [{ expect: ["downloaded:a.csv"] }] };
  const done = await run({ url: `${base}/files`, ...input }, press("Get CSV"), DONE);
  expect(done.status).toBe("done");
  await inDirectory(tmpPath(), async () => {
    for (const source of [{ from_session: true, session: "s" }, { from_log: String(done.log) }]) {
      const saved = await executePlaybook({ action: "save", id: "s/dl", ...source });
      expect(saved.playbook?.steps).toEqual(['Click "Get CSV"', "Checkpoint downloaded:a.csv"]);
    }
  });
});
