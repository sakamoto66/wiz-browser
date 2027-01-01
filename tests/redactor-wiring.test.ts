/** The session's redactor reaches the page-closed line, also after a later call of a persistent session. */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { PageClosedInfo } from "../src/browser/index.ts";
import type { State } from "../src/storage/state.ts";
import { tmpPath } from "./helpers.ts";

test("a value given in a later call of a persistent session is masked in page_closed", async () => {
  const closed: ((info: PageClosedInfo) => void)[] = [];
  vi.resetModules();
  vi.doMock("../src/engines/index.ts", () => ({
    chooseEngine: () => "mock",
    engineFor: () => ({
      capabilities: { sharedContext: false },
      attach: async (...args: unknown[]) => {
        closed.push(args[4] as (info: PageClosedInfo) => void);
        return { close: async () => {} };
      },
    }),
  }));
  const { attachDriver, detachPersistentDriver } = await import("../src/service/session-drivers.ts");
  const { enablePersistentMode } = await import("../src/service/session-registry.ts");
  const log = join(tmpPath(), "run.jsonl");
  const state = (values: object[]): State => ({ log, engine: "mock", plan: { values } });

  enablePersistentMode(true);
  try {
    await attachDriver(state([]), null, null, "wiring");
    await attachDriver(state([{ label: "City", value: "DpKyoto9" }]), null, null, "wiring");
    expect(closed).toHaveLength(1);
    closed[0]?.({ url: "https://x.test/s?city=DpKyoto9", remainingTabs: 1 });
    expect(readFileSync(log, "utf8")).toContain("city={City}");
  } finally {
    await detachPersistentDriver("wiring");
    enablePersistentMode(false);
    vi.doUnmock("../src/engines/index.ts");
  }
});
