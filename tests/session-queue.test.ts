/** Operations on one session run one at a time, each on the state the one before it saved. */

import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as engines from "../src/engines/index.ts";
import { closeAllPersistentSessions, enablePersistentMode } from "../src/service/index.ts";
import { executePlaybook } from "../src/service/playbook.ts";
import { executeSession } from "../src/service/session.ts";
import { abortSessionForShutdown, runSessionOp } from "../src/service/session-ops.ts";
import { requireActiveSession, saveActiveSession } from "../src/service/session-use.ts";
import { executeVerify } from "../src/service/verify.ts";
import * as session from "../src/storage/session.ts";
import { tmpPath } from "./helpers.ts";

const PAGE = { url: "https://demo.test/", title: "Demo", text: "Hello World", w: 1280, h: 720, actions: [] };

function seed(id: string): void {
  session.save(
    {
      id,
      engine: "chrome",
      start_url: PAGE.url,
      page: PAGE,
      plan: { goal: "g", values: [], notes: [], attempt: 1 },
      history: [],
      decisions: 0,
      max_attempts: 2,
      max_actions: 30,
      max_decisions: 60,
      log: join(tmpPath(), "run.jsonl"),
    } as session.State,
    id,
  );
}

/** An operation that holds the session until `finish`, then saves one more history entry. */
function longOp(sid: string, last: (op: { markClosing: () => void }) => Promise<unknown> = async () => {}) {
  let finish = () => {};
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const done = runSessionOp(sid, async (op) => {
    const state = requireActiveSession(sid);
    await held;
    state.history.push({ step: 1, attempt: 1, kind: "click", action: "Save", url: PAGE.url, page_changed: true });
    saveActiveSession(sid, state);
    await last(op);
  });
  return { finish, done };
}

let observed = 0;

beforeEach(() => {
  observed = 0;
  enablePersistentMode(true);
  vi.spyOn(session, "stopChrome").mockResolvedValue(undefined);
  const observe = async () => {
    observed++;
    return PAGE;
  };
  vi.spyOn(engines, "engineFor").mockReturnValue({
    ...engines.engineFor("chrome"),
    attach: async () => ({ close: async () => {}, observe }) as never,
  });
});

afterEach(async () => {
  await closeAllPersistentSessions();
  enablePersistentMode(false);
  vi.restoreAllMocks();
});

const saveFromSession = (sid: string) =>
  executePlaybook({ action: "save", id: "demo/queued", from_session: true, session: sid });

test("a save from a session waits, and distills what the operation before it saved", async () => {
  seed("q-distill");
  vi.spyOn(process, "cwd").mockReturnValue(tmpPath());
  const first = longOp("q-distill");
  const second = saveFromSession("q-distill");
  first.finish();
  await first.done;
  expect((await second).playbook?.steps).toEqual(['Click "Save"']);
});

test("a save from a session is refused while it closes, and ended by a shutdown", async () => {
  seed("q-distill-end");
  vi.spyOn(process, "cwd").mockReturnValue(tmpPath());
  const first = longOp("q-distill-end");
  const waiting = expect(saveFromSession("q-distill-end")).rejects.toThrow("aborted by MCP shutdown");
  const down = abortSessionForShutdown("q-distill-end", 200);
  await waiting;
  first.finish();
  await Promise.all([first.done, down]);

  const second = longOp("q-distill-end");
  const close = executeSession({ action: "close", session: "q-distill-end", status: "done" });
  await expect(saveFromSession("q-distill-end")).rejects.toThrow('Session "q-distill-end" is closing.');
  second.finish();
  await Promise.all([second.done, close]);
});

const verify = (sid: string) => executeVerify({ session: sid, expect: ["text:Hello"] });

test("a verify asked for during another operation waits, and keeps what that one saved", async () => {
  seed("q-order");
  seed("q-other");
  const first = longOp("q-order");
  const second = verify("q-order");
  // Another session is not held up, and being selected meanwhile does not redirect the waiting call.
  expect((await verify("q-other")).overall).toBe("ACCEPT");
  expect(observed).toBe(1);
  first.finish();
  await first.done;
  expect(await second).toMatchObject({ session: "q-order", overall: "ACCEPT" });
  expect(session.load("q-order")?.history).toHaveLength(1);
});

test("an operation that failed does not hold up the next one", async () => {
  seed("q-failed");
  const first = longOp("q-failed", async () => {
    throw new Error("boom");
  });
  const second = verify("q-failed");
  first.finish();
  await expect(first.done).rejects.toThrow("boom");
  expect((await second).overall).toBe("ACCEPT");
});

test("a close from inside an operation ends the calls still waiting instead of waiting for them", async () => {
  seed("q-close");
  const first = longOp("q-close", async ({ markClosing }) => {
    markClosing();
    await executeSession({ action: "close", session: "q-close", status: "done" });
  });
  const second = verify("q-close");
  const refused = expect(second).rejects.toThrow('Session "q-close" is closing.');
  first.finish();
  await first.done;
  await refused;
  expect(observed).toBe(0);
  expect(session.load("q-close")).toBeNull();
});

test("a close asked for from outside runs after the calls that came before it", async () => {
  seed("q-last");
  const first = longOp("q-last");
  const second = verify("q-last");
  const close = executeSession({ action: "close", session: "q-last", status: "done" });
  first.finish();
  expect((await second).overall).toBe("ACCEPT");
  expect((await close).status).toBe("done");
  await first.done;
  expect(session.load("q-last")).toBeNull();
});

test("a shutdown ends a waiting call without running it", async () => {
  seed("q-shutdown");
  const first = longOp("q-shutdown");
  const refused = expect(verify("q-shutdown")).rejects.toThrow("aborted by MCP shutdown");
  const down = abortSessionForShutdown("q-shutdown", 200);
  await refused;
  first.finish();
  await Promise.all([first.done, down]);
  expect(observed).toBe(0);
});
