/** Regressions found by the fourth audit in `browser_do`, on real Chrome with Jev stubbed. */

import { afterEach, beforeEach, expect, test } from "vitest";
import { closeAllPersistentSessions, enablePersistentMode, executeDo } from "../../src/service/index.ts";
import { type PlaybookSpec, savePlaybook } from "../../src/storage/playbook.ts";
import { inDirectory, tmpPath } from "../helpers.ts";
import { isolate, ScriptedJev } from "../jev.ts";
import { fixture } from "./support.ts";

let cleanup: () => Promise<void>;

beforeEach(() => {
  ({ cleanup } = isolate());
  enablePersistentMode(true);
});

afterEach(async () => {
  await closeAllPersistentSessions();
  enablePersistentMode(false);
  await cleanup();
});

test("a trial names the large region the playbook never used, and not the one it pressed in", async () => {
  const long = Array.from({ length: 100 }, (_, i) => `<p>Line ${i} of long text</p>`).join("");
  const url = fixture(
    "trial.html",
    `<title>Trial</title><nav aria-label="Tools"><button onclick="done.textContent='Saved'">Save</button>${long}</nav>
    <main><p id="done"></p></main><aside aria-label="Promo">${long}</aside>`,
  );
  const spec: PlaybookSpec = {
    id: "s/trial",
    title: "Save",
    status: "draft",
    domains: [],
    start_url: url,
    mode: "normal",
    facts: [],
    params: {},
    steps: [],
    step_specs: [
      { what: "Save", actor: "agent", action: "click", target: "Save" },
      { what: "Saved", actor: "agent", action: "checkpoint", expect: ["text:Saved"] },
    ],
  };
  // A playbook for a local page is saved in the project, so the project is a folder of its own.
  const result = await inDirectory(tmpPath(), () => {
    savePlaybook(spec);
    return executeDo({ session: "trial", playbook: "s/trial", allow_draft: true });
  });
  expect(result.status).toBe("done");
  expect(result.trial_diagnostics?.skip_candidates).toEqual([expect.stringMatching(/^aside:Promo \(\d+ chars\)$/)]);
});

test("a call with a note after a stuck one asks Jev again", async () => {
  const url = fixture(
    "stuck.html",
    "<title>Stuck</title><button>One</button><button>Two</button><button>Three</button>",
  );
  ScriptedJev.moves = [
    ["CLICK", "One", null],
    ["CLICK", "Two", null],
    ["CLICK", "Three", null],
    ["DONE", null, null],
  ];
  const first = await executeDo({ session: "stuck", url, goal: "Finish it" });
  expect(first.status).toBe("stuck");
  expect(ScriptedJev.states).toHaveLength(3);
  const second = await executeDo({ session: "stuck", note: "It is finished" });
  expect(ScriptedJev.states).toHaveLength(4);
  expect(second.status).toBe("done");
});
