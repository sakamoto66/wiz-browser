import { describe, expect, test, vi } from "vitest";
import { DocumentGuards } from "../src/browser/document-guards.ts";

function session(send: () => Promise<unknown> = async () => ({})) {
  return { on: vi.fn(), send: vi.fn(send), detach: vi.fn(async () => {}) };
}

function target(cdp: ReturnType<typeof session>) {
  const browser = { newBrowserCDPSession: vi.fn(async () => session()) };
  return { ownContext: false, endpoint: null, cdp: cdp as never, browser: browser as never };
}

describe("DocumentGuards.allow", () => {
  test("a failed guard is put on again by the next call, not reported as in force", async () => {
    const guards = new DocumentGuards();
    let fail = true;
    const cdp = session(async () => {
      if (fail) throw new Error("Fetch.enable failed");
      return {};
    });

    await expect(guards.allow(["a.test"], target(cdp))).rejects.toThrow("Fetch.enable failed");
    expect(guards.active).toBe(false);

    fail = false;
    await guards.allow(["a.test"], target(cdp));
    expect(cdp.send).toHaveBeenCalledTimes(2);
    expect(guards.active).toBe(true);
  });
});
