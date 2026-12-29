/** Unit tests for settleScript: monotonic clock, ARIA loading selectors, two-tier caps, and quiet env override. */

import { afterEach, describe, expect, test, vi } from "vitest";
import { SETTLE_ACTIVE_CAP_MS, SETTLE_CAP_MS, settleScript } from "../src/browser/scripts/index.ts";
import { formatExceptionDetails, observeWithRetry } from "../src/browser/settle.ts";
import { StalePage } from "../src/core/types.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("settleScript", () => {
  test("uses performance.now() exclusively and never Date.now()", () => {
    const script = settleScript();
    expect(script).toContain("performance.now()");
    expect(script).not.toContain("Date.now");
  });

  test("exports default caps (2000 / 5000) and embeds them in generated script", () => {
    expect(SETTLE_CAP_MS).toBe(2000);
    expect(SETTLE_ACTIVE_CAP_MS).toBe(5000);

    const script = settleScript();
    expect(script).toContain(`seenLoading ? ${SETTLE_ACTIVE_CAP_MS} : ${SETTLE_CAP_MS}`);
  });

  test("applies custom capMs and activeCapMs, clamping activeCapMs >= capMs >= 0", () => {
    expect(settleScript({ capMs: 800, activeCapMs: 3200 })).toContain("seenLoading ? 3200 : 800");
    expect(settleScript({ capMs: 1200, activeCapMs: 400 })).toContain("seenLoading ? 1200 : 1200");
    expect(settleScript({ capMs: -10, activeCapMs: -5 })).toContain("seenLoading ? 0 : 0");
  });

  test("checks visible ARIA busy and indeterminate progressbar indicators including ancestor visibility", () => {
    const script = settleScript();
    expect(script).toContain('[aria-busy="true"], [role="progressbar"]:not([aria-valuenow])');
    expect(script).toContain("getBoundingClientRect()");
    expect(script).toContain("getComputedStyle(cur)");
    expect(script).toContain("cur.parentElement");
  });

  test("honors WIZ_BROWSER_SETTLE_QUIET_MS environment override", () => {
    vi.stubEnv("WIZ_BROWSER_SETTLE_QUIET_MS", "25");
    expect(settleScript()).toContain("now - last >= 25");
  });

  test("formatExceptionDetails extracts concise error detail and observeWithRetry retries StalePage", async () => {
    expect(
      formatExceptionDetails({ exception: { description: "TypeError: Cannot read properties of null\n    at foo" } }),
    ).toBe("js_exception:TypeError: Cannot read properties of null");
    expect(formatExceptionDetails({ text: "Uncaught SyntaxError" })).toBe("js_exception:Uncaught SyntaxError");

    let calls = 0;
    const recovered = await observeWithRetry(async () => {
      calls += 1;
      if (calls < 3) throw new StalePage("Document changed during evaluation", ["js_exception:transient"]);
      return { ok: true };
    });
    expect(recovered).toEqual({ ok: true });
    expect(calls).toBe(3);
  });
});
