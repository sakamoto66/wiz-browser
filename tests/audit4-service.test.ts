/** Regressions found by the fourth audit in the MCP, service and storage code. No browser and no model calls. */

import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { AgentResult } from "../src/agent/index.ts";
import { deps } from "../src/commands/context.ts";
import { shutdownSessions } from "../src/mcp/shutdown.ts";
import { sessionWorker } from "../src/mcp/worker-client.ts";
import { applyPlaybookReceipt } from "../src/service/do-receipt.ts";
import { closeAllPersistentSessions, enablePersistentMode, executePlaybook } from "../src/service/index.ts";
import type { DoResult } from "../src/service/types.ts";
import { type Playbook, savePlaybook } from "../src/storage/playbook.ts";
import * as session from "../src/storage/session.ts";
import { fileFor } from "../src/storage/session-paths.ts";
import { tmpPath } from "./helpers.ts";

const { startChrome } = deps;

afterEach(async () => {
  deps.startChrome = startChrome;
  await closeAllPersistentSessions();
  enablePersistentMode(false);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

test("a batch opens no further browser once the server shuts down", async () => {
  vi.stubEnv("TYPESAFE_API_KEY", "test-key");
  enablePersistentMode(true);
  const spec = { title: "t", status: "approved", domains: [], mode: "normal", facts: [], params: {} } as const;
  savePlaybook(
    { ...spec, domains: [], facts: [], id: "s/batch", start_url: "https://a.example/", steps: ["Look"] },
    "user",
  );
  let starts = 0;
  deps.startChrome = ((options: { signal: AbortSignal }) => {
    starts += 1;
    return new Promise((_, reject) => {
      options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
    });
  }) as never;
  const run = executePlaybook({ action: "run_batch", id: "s/batch", items: [{}, {}, {}] });
  await vi.waitFor(() => expect(starts).toBe(1));
  await shutdownSessions({ inFlight: new Set([run]), inFlightCloses: new Set(), abort: () => {} });
  expect(starts).toBe(1);
  expect((await run).batch).toMatchObject({ total: 3, ran: 1, stopped_early: "shutdown" });
});

test("sessions of a process that dies while it closes them are cleaned up", async () => {
  const script = join(tmpPath(), "worker.mjs");
  writeFileSync(
    script,
    "process.on('message', (m) => { if (m.shutdown) process.exit(1); process.send({ id: m.id, result: 1 }); });",
  );
  const stop = vi.spyOn(session, "stopChrome").mockResolvedValue(undefined);
  session.save({ engine: "chrome", pid: 999_999_999, profile: "" }, "dying");
  const worker = sessionWorker({ script });
  await worker.call("browser_do", { session: "dying" });
  await worker.close();
  expect(session.load("dying")).toBeNull();
  expect(stop).toHaveBeenCalledOnce();
});

test("a session lock whose holder has not written its pid yet is not taken over", () => {
  mkdirSync(session.home(), { recursive: true });
  const path = fileFor("new-lock", "session", ".lock");
  writeFileSync(path, "");
  expect(() => session.lock("new-lock")).toThrow(/is busy:/);
  const old = new Date(Date.now() - 10_000);
  utimesSync(path, old, old); // Its holder died before it wrote the pid.
  const release = session.lock("new-lock");
  expect(readFileSync(path, "utf8")).toBe(String(process.pid));
  release();
});

/** The receipt of a playbook run that ended `done` on this page. */
function receipt(page: Record<string, unknown>, extra: { fields?: string[]; log?: string } = {}): DoResult {
  const result = { status: "done" } as DoResult;
  const playbook = { id: "s/out", kind: "workflow", step_specs: [], output: { fields: extra.fields } };
  applyPlaybookReceipt({
    result,
    state: { page: { actions: [], ...page }, history: [], plan: {}, log: extra.log },
    agentResult: { decisions: 0 } as AgentResult,
    playbook: playbook as unknown as Playbook,
    allowDraft: true,
  });
  return result;
}

test("a playbook's output takes the line of the field, not an earlier one that begins with its name", () => {
  const read = (text: string, field: string) => receipt({ text }, { fields: [field] }).output?.[field];
  expect(read("Total items: 3\nTotal: 50", "Total")).toBe("50");
  expect(read("Total items: 3\nTotal : 50", "Total")).toBe("50");
  expect(read("合計：5,000円 (税:10%)", "合計")).toBe("5,000円 (税:10%)");
  expect(read("Total 50", "Total")).toBe("50");
});

test("a trial names the large regions that no step acted in, as an observation gives them", () => {
  const log = join(tmpPath(), "run.jsonl");
  writeFileSync(log, `${JSON.stringify({ type: "step", region: "nav:Shop/form:Search" })}\n`);
  const regions = ["page", "main:Items", "nav:Shop", "aside:Promo"].map((key) => ({ key, text_chars: 3000 }));
  const result = receipt({ text: "", regions }, { log });
  expect(result.trial_diagnostics?.skip_candidates).toEqual(["aside:Promo (3000 chars)"]);
});
