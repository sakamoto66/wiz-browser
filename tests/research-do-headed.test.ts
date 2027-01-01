/** The research `do` command must leave out `--headed` when it was not given: `false` would change a headed session. */

import { expect, test, vi } from "vitest";

test("omitting --headed passes no headed argument", async () => {
  // The test setup has already loaded the service, so the command is imported afresh over the mock.
  const executeDo = vi.fn(async (_input: { headed?: boolean }) => ({ status: "done" }));
  vi.resetModules();
  vi.doMock("../src/service/do.ts", () => ({ executeDo }));
  const { doCommand } = await import("../research/cli/do.ts");
  const log = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    await doCommand.run({ id: "s", headed: false });
    await doCommand.run({ id: "s", headed: true });
  } finally {
    log.mockRestore();
    vi.doUnmock("../src/service/do.ts");
  }
  expect(executeDo.mock.calls.map(([input]) => input.headed)).toEqual([undefined, true]);
});
