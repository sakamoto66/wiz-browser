/** Obscura compatibility unit tests (no live browser or model calls). */

import type { Frame, Page as PlaywrightPage } from "playwright-core";
import { describe, expect, test, vi } from "vitest";
import { type ActionContext, dispatchAction } from "../src/browser/actions/handlers.ts";
import { FrameRegistry } from "../src/browser/frames.ts";
import { COMPAT, MIN_FRAME_SIDE } from "../src/browser/scripts/index.ts";
import type { Action, Page } from "../src/core/types.ts";

describe("Obscura compatibility", () => {
  test("COMPAT includes HTMLTableElement.prototype.caption polyfill and inline-block link rule", () => {
    expect(COMPAT).toContain("HTMLTableElement");
    expect(COMPAT).toContain("'caption'");
    expect(COMPAT).toContain(":scope > caption");
    expect(COMPAT).toContain(":where(a[href]:not([hidden])) { display: inline-block; }");
  });

  test("FrameRegistry.offset falls back to parentFrame.evaluate when frameElement throws", async () => {
    const registry = new FrameRegistry();
    const evaluate = vi.fn().mockResolvedValue({ x: 12, y: 34 });
    const parent = {
      isDetached: () => false,
      evaluate,
    } as unknown as Frame;
    const child = {
      frameElement: vi.fn().mockRejectedValue(new Error("Unknown DOM method: getFrameOwner")),
      parentFrame: () => parent,
      url: () => "http://127.0.0.1:1234/child.html",
    } as unknown as Frame;

    const offset = await registry.offset(child);
    expect(offset).toEqual({ x: 12, y: 34 });
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(evaluate.mock.calls[0][1]).toEqual(["http://127.0.0.1:1234/child.html", MIN_FRAME_SIDE]);
  });

  test("dispatchAction uses in-frame evaluation for child-frame click and fill only in compat mode", async () => {
    const pageStub = {
      url: "http://127.0.0.1/main",
      title: "main",
      w: 1280,
      h: 720,
      text: "",
      actions: [],
      marker: [],
    } as unknown as Page;

    const makeCtx = (compat: boolean) => {
      const call = vi.fn().mockResolvedValue(undefined);
      const evaluateFor = vi.fn(async (_node: unknown, expr: string) => {
        if (expr.includes("action =>") || expr.startsWith("(action =>")) return { x: 20, y: 10 };
        return true;
      });
      const frames = new FrameRegistry();
      vi.spyOn(frames, "get").mockReturnValue({} as Frame);
      vi.spyOn(frames, "offset").mockResolvedValue({ x: 50, y: 100 });
      vi.spyOn(frames, "toPage").mockResolvedValue({ x: 70, y: 110 });
      const ctx: ActionContext = {
        page: {} as PlaywrightPage,
        frames,
        downloads: { collect: vi.fn().mockResolvedValue([]) } as never,
        compat,
        evaluate: vi.fn().mockResolvedValue([1280, 720]),
        evaluateFor,
        call,
        switchTab: vi.fn(),
      };
      return { ctx, call, evaluateFor };
    };

    const childClick: Action = { id: "e1", node: 1_000_002, role: "button", kind: "click", label: "Place order" };
    const childFill: Action = { id: "e2", node: 1_000_001, role: "textbox", kind: "fill", label: "Name" };
    const mainClick: Action = { id: "e3", node: 5, role: "button", kind: "click", label: "Top" };

    // compat=true on child frame: evaluates click/fill in frame without Input.dispatchMouseEvent / insertText
    const compatCtx = makeCtx(true);
    await dispatchAction(compatCtx.ctx, childClick, pageStub, null);
    await dispatchAction(compatCtx.ctx, childFill, pageStub, "Mika");
    expect(compatCtx.call).not.toHaveBeenCalled();
    expect(compatCtx.evaluateFor).toHaveBeenCalledWith(1_000_002, expect.stringContaining("e.click()"));
    expect(compatCtx.evaluateFor).toHaveBeenCalledWith(1_000_001, expect.stringContaining('"Mika"'));

    // compat=true on main frame: still uses CDP mouse events
    await dispatchAction(compatCtx.ctx, mainClick, pageStub, null);
    expect(compatCtx.call).toHaveBeenCalledWith(
      "Input.dispatchMouseEvent",
      expect.objectContaining({ type: "mousePressed" }),
    );

    // compat=false on child frame: still uses CDP mouse events and insertText
    const chromeCtx = makeCtx(false);
    await dispatchAction(chromeCtx.ctx, childClick, pageStub, null);
    await dispatchAction(chromeCtx.ctx, childFill, pageStub, "Mika");
    expect(chromeCtx.call).toHaveBeenCalledWith(
      "Input.dispatchMouseEvent",
      expect.objectContaining({ type: "mousePressed" }),
    );
    expect(chromeCtx.call).toHaveBeenCalledWith("Input.insertText", { text: "Mika" });
  });
});
