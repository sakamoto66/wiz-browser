/** browser_do says which playbooks it could not read: the run goes on without them. */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { executeDo } from "../../src/service/do.ts";
import { executeSession } from "../../src/service/session.ts";
import { tmpPath } from "../helpers.ts";
import { isolate, ScriptedJev } from "../jev.ts";

test("a browser_do reply lists the unreadable playbooks", async () => {
  const jev = isolate();
  ScriptedJev.moves = [["DONE", null, null]];
  const home = tmpPath();
  mkdirSync(join(home, "playbooks"), { recursive: true });
  writeFileSync(join(home, "playbooks", "bad.toml"), "title =\n");
  vi.stubEnv("WIZ_BROWSER_HOME", home);
  const reply = await executeDo({ goal: "read the page", url: "data:text/html,<p>hi</p>" });
  try {
    expect(reply.status).toBe("done");
    expect(reply.broken_files).toEqual([expect.stringContaining(join(home, "playbooks", "bad.toml"))]);
  } finally {
    await executeSession({ action: "close", status: "abandoned" });
    await jev.cleanup();
  }
});
