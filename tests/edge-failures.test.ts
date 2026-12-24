import { expect, test, vi } from "vitest";
import type { ActionContext } from "../src/browser/actions/context.ts";
import { dispatchAction } from "../src/browser/actions/index.ts";
import { Browser } from "../src/browser/index.ts";
import { type Action, type Page, PolicyError, StalePage } from "../src/core/types.ts";
import { postJson } from "../src/policies/jev-client.ts";

/** A Browser with only the CDP session that evaluate() talks to. */
function browserWithSend(send: () => Promise<unknown>): Browser {
  const browser = Object.create(Browser.prototype) as Browser;
  Object.assign(browser, { cdp: { send: vi.fn(send) } });
  return browser;
}

test("evaluate reports a navigation as StalePage", async () => {
  const browser = browserWithSend(async () => {
    throw new Error("Execution context was destroyed, most likely because of a navigation.");
  });
  await expect(browser.evaluate("scrollY")).rejects.toThrow(StalePage);
});

test("evaluate surfaces a closed browser or dropped connection as it is, not as StalePage", async () => {
  const browser = browserWithSend(async () => {
    throw new Error("Browser has been closed");
  });
  const error = await browser.evaluate("scrollY").catch((e: unknown) => e);
  expect(error).not.toBeInstanceOf(StalePage);
  expect((error as Error).message).toBe("Browser has been closed");
});

test("evaluate surfaces 'Inspected target navigated or closed' as the original error, not StalePage", async () => {
  const browser = browserWithSend(async () => {
    throw new Error("Protocol error (Runtime.evaluate): Inspected target navigated or closed");
  });
  const error = await browser.evaluate("scrollY").catch((e: unknown) => e);
  expect(error).not.toBeInstanceOf(StalePage);
  expect((error as Error).message).toBe("Protocol error (Runtime.evaluate): Inspected target navigated or closed");
});

test("evaluate still reports 'Inspected target navigated' without closure as StalePage", async () => {
  const browser = browserWithSend(async () => {
    throw new Error("Protocol error (Runtime.evaluate): Inspected target navigated");
  });
  await expect(browser.evaluate("scrollY")).rejects.toThrow(StalePage);
});

test("evaluate keeps a JavaScript exception in the page as StalePage", async () => {
  const browser = browserWithSend(async () => ({ exceptionDetails: { text: "ReferenceError" } }));
  await expect(browser.evaluate("missing()")).rejects.toThrow(StalePage);
});

test("a scroll aims the wheel at the middle of the visible viewport", async () => {
  const dispatched: Record<string, unknown>[] = [];
  let scrollY = 0;
  const ctx = {
    page: {} as never,
    downloads: {} as never,
    call: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
      if (method === "Input.dispatchMouseEvent") {
        dispatched.push(params);
        scrollY = 200;
      }
      return undefined;
    }),
    evaluate: vi.fn(async () => scrollY),
    evaluateFor: vi.fn(),
    frames: {} as never,
    switchTab: vi.fn(),
  } as unknown as ActionContext;
  const action = { id: "s1", kind: "scroll", delta: 200, label: "Scroll" } as unknown as Action;
  const page = {} as Page;
  await dispatchAction(ctx, action, page, null);
  expect(dispatched).toEqual([expect.objectContaining({ type: "mouseWheel", x: 400, y: 300, deltaY: 200 })]);
});

test.each([
  ["throws", async () => Promise.reject(new Error("Page.getLayoutMetrics not supported"))],
  ["omits cssVisualViewport", async () => ({})],
  ["returns non-positive dimensions", async () => ({ cssVisualViewport: { clientWidth: 0, clientHeight: 600 } })],
])("scroll falls back to (550, 650) when Page.getLayoutMetrics %s", async (_label, metrics) => {
  const dispatched: Record<string, unknown>[] = [];
  let scrollY = 0;
  const ctx = {
    page: {} as never,
    downloads: {} as never,
    call: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "Page.getLayoutMetrics") return await metrics();
      if (method === "Input.dispatchMouseEvent") {
        dispatched.push(params);
        scrollY = 200;
      }
      return undefined;
    }),
    evaluate: vi.fn(async () => scrollY),
    evaluateFor: vi.fn(),
    frames: {} as never,
    switchTab: vi.fn(),
  } as unknown as ActionContext;
  const action = { id: "s1", kind: "scroll", delta: 200, label: "Scroll" } as unknown as Action;
  await dispatchAction(ctx, action, {} as Page, null);
  expect(dispatched).toEqual([expect.objectContaining({ type: "mouseWheel", x: 550, y: 650, deltaY: 200 })]);
});

test("a Jev connection failure keeps its error name and system code in the diagnostic, not the URL", async () => {
  const fetchJson = vi.fn(async () => {
    const cause = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    throw new TypeError("fetch failed", { cause });
  });
  const error = await postJson(fetchJson as never, "key", { q: 1 }).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(PolicyError);
  expect((error as PolicyError).message).toBe("Jev connection failed; no action executed.");
  expect((error as PolicyError).diagnostic).toEqual({ connection: "TypeError:ECONNRESET" });
});

test("a Jev timeout is recorded by its error name", async () => {
  const fetchJson = vi.fn(async () => {
    throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  });
  const error = await postJson(fetchJson as never, "key", { q: 1 }).catch((e: unknown) => e);
  expect((error as PolicyError).diagnostic).toEqual({ connection: "TimeoutError" });
});
