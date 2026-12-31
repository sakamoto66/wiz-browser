/** Per-kind action execution handlers (wait, tab, reveal, upload, scroll, select, hover, click, fill). */

import { sleep } from "../../core/format.ts";
import { type Action, MutationUncertain, type Page, PolicyError, StalePage } from "../../core/types.ts";
import { frameOf } from "../frames.ts";
import { IS_FOCUSED, REVEAL, SELECT_OPTION, SELECT_TEXT } from "../scripts/index.ts";
import { scrollElementExpression } from "../scroll-element.ts";
import type { ActionContext } from "./context.ts";
import { frameClick, frameFill, frameHover } from "./in-frame.ts";
import { type ClickPoint, resolveClickTarget } from "./target.ts";
import { uploadFile } from "./upload.ts";

export type { ActionContext } from "./context.ts";

interface ActionHandler {
  /** If true, errors thrown during run() are wrapped in MutationUncertain (never retried). */
  mutates?: boolean;
  /** If true, resolves viewport click coordinates before calling run(). */
  needsTarget?: boolean;
  /** Runs after run() succeeded. Its errors are not wrapped. */
  afterRun?(ctx: ActionContext): Promise<void>;
  run(ctx: ActionContext, action: Action, page: Page, text: string | null, point: ClickPoint | null): Promise<void>;
}

const SCROLL_WAIT_MS = 500;
const SCROLL_POLL_MS = 25;
const SCROLL_FALLBACK = { x: 550, y: 650 };

// A map or a drawing area in the middle of the page takes the wheel for itself, so the page would never scroll past it.
// A list that scrolls itself takes the wheel too, and moves a scroll position under it.
const NOTE_WHEEL = `(() => {
  const c=window.__browserLab;
  if (!c) return;
  c.wheel=null;
  addEventListener('wheel', event=>{
    c.wheel={event, tops:event.composedPath().filter(e=>e instanceof Element).map(e=>[e, e.scrollTop])};
  }, {capture:true, once:true, passive:true});
})()`;
// Not where the page itself is locked, as behind a dialog.
const SCROLL_PAST_WHEEL = `(delta => {
  const wheel=window.__browserLab?.wheel;
  if (!wheel?.event.defaultPrevented || wheel.tops.some(([e, top])=>e.scrollTop!==top)) return;
  if ([document.documentElement, document.body].some(e=>/hidden|clip/.test(getComputedStyle(e).overflowY))) return;
  scrollBy({top:delta, behavior:'instant'});
})`;

async function scrollCenter(ctx: ActionContext): Promise<{ x: number; y: number }> {
  try {
    const metrics = (await ctx.call("Page.getLayoutMetrics")) as {
      cssVisualViewport?: { clientWidth?: unknown; clientHeight?: unknown };
    } | null;
    const width = metrics?.cssVisualViewport?.clientWidth;
    const height = metrics?.cssVisualViewport?.clientHeight;
    if (
      typeof width === "number" &&
      Number.isFinite(width) &&
      width > 0 &&
      typeof height === "number" &&
      Number.isFinite(height) &&
      height > 0
    ) {
      return { x: Math.floor(width / 2), y: Math.floor(height / 2) };
    }
  } catch {
    // Engines without Page.getLayoutMetrics or cssVisualViewport fall back to a default point.
  }
  return SCROLL_FALLBACK;
}

async function click(ctx: ActionContext, x: number, y: number): Promise<void> {
  for (const type of ["mousePressed", "mouseReleased"]) {
    await ctx.call("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  }
}

async function replaceText(ctx: ActionContext, text: string | null, field: unknown = null): Promise<void> {
  if (text === null) throw new MutationUncertain("Field was focused without text");
  const modifiers = process.platform === "darwin" ? 4 : 2;
  const key = { key: "a", code: "KeyA", modifiers };
  await ctx.call("Input.dispatchKeyEvent", { type: "keyDown", commands: ["selectAll"], ...key });
  await ctx.call("Input.dispatchKeyEvent", { type: "keyUp", ...key });
  if (field !== null) await ctx.evaluateFor(field, `${SELECT_TEXT}(${JSON.stringify(field)})`).catch(() => {});
  await ctx.call("Input.insertText", { text });
}

async function selectOption(ctx: ActionContext, action: Action): Promise<void> {
  if (frameOf(action.node) !== 0) {
    const done = await ctx.evaluateFor(action.node, `${SELECT_OPTION}(${JSON.stringify(action)})`);
    if (done !== true) throw new MutationUncertain("Dropdown change was not confirmed");
    return;
  }
  const response = await ctx.call("Runtime.evaluate", {
    expression: `${SELECT_OPTION}(${JSON.stringify(action)})`,
    returnByValue: true,
  });
  if (response?.result?.value !== true) throw new MutationUncertain("Dropdown change was not confirmed");
}

const ACTION_HANDLERS: Record<string, ActionHandler> = {
  wait: {
    async run() {
      await sleep(100);
    },
  },
  tab: {
    async run(ctx, action, page) {
      await ctx.switchTab(action, page);
    },
  },
  reveal: {
    async run(ctx, action) {
      const found = await ctx.evaluateFor(action.node, `${REVEAL}(${JSON.stringify(action.node)})`);
      if (!found) throw new StalePage("Target changed", ["target_gone"]);
    },
  },
  upload: {
    async run(ctx, action, _page, text) {
      await uploadFile(ctx, action, text);
    },
  },
  scroll: {
    mutates: true,
    async run(ctx, action) {
      // The wheel input only queues the scroll; a following observe (or the next
      // scroll back up) can run before the page has moved. Wait briefly for
      // scrollY to change. Best effort: an unreadable position skips the wait,
      // and a page that cannot scroll exits at the deadline instead of failing.
      let before: unknown;
      try {
        before = await ctx.evaluate("scrollY");
      } catch {
        before = undefined;
      }
      // The wheel goes to the middle of the visible viewport: a fixed point can fall outside a small one.
      const { x, y } = await scrollCenter(ctx);
      await ctx.evaluate(NOTE_WHEEL).catch(() => {});
      await ctx.call("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x,
        y,
        deltaX: 0,
        deltaY: action.delta,
      });
      if (typeof before !== "number") return;
      const deadline = Date.now() + SCROLL_WAIT_MS;
      while (Date.now() < deadline) {
        await sleep(SCROLL_POLL_MS);
        let now: unknown;
        try {
          now = await ctx.evaluate("scrollY");
        } catch {
          return;
        }
        if (now !== before) return;
      }
      await ctx.evaluate(`${SCROLL_PAST_WHEEL}(${JSON.stringify(action.delta)})`).catch(() => {});
    },
  },
  scroll_element: {
    mutates: true,
    async run(ctx, action) {
      let result: unknown;
      try {
        result = await ctx.evaluateFor(action.node, scrollElementExpression(action));
      } catch {
        throw new MutationUncertain("Nested scroll was interrupted");
      }
      if (result === "stale") throw new StalePage("Nested scroll target changed since observation", ["scroll_target"]);
      if (result !== true) throw new MutationUncertain("Nested scroll was not confirmed");
    },
  },
  select: {
    mutates: true,
    needsTarget: true,
    async run(ctx, action) {
      await selectOption(ctx, action);
    },
  },
  hover: {
    mutates: true,
    needsTarget: true,
    async run(ctx, action, _page, _text, point) {
      if (ctx.compat && frameOf(action.node) !== 0) {
        await frameHover(ctx, action);
        await sleep(150);
        return;
      }
      const { x, y } = point as ClickPoint;
      await ctx.call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await sleep(150);
    },
  },
  click: {
    mutates: true,
    needsTarget: true,
    async afterRun(ctx) {
      await ctx.downloads.collect();
    },
    async run(ctx, action, _page, _text, point) {
      if (ctx.compat && frameOf(action.node) !== 0) {
        await frameClick(ctx, action);
        return;
      }
      const { x, y } = point as ClickPoint;
      await click(ctx, x, y);
    },
  },
  fill: {
    mutates: true,
    needsTarget: true,
    async run(ctx, action, _page, text, point) {
      if (ctx.compat && frameOf(action.node) !== 0) {
        await frameFill(ctx, action, text);
        return;
      }
      const { x, y, widget } = point as ClickPoint;
      await click(ctx, x, y);
      if (widget || action.code_editor) {
        let focused = false;
        for (let i = 0; i < 5; i++) {
          await sleep(50);
          if ((await ctx.evaluateFor(action.node, `${IS_FOCUSED}(${JSON.stringify(action.node)})`)) === true) {
            focused = true;
            break;
          }
        }
        if (!focused) throw new MutationUncertain("Editor did not receive focus after click");
      }
      await replaceText(ctx, text, widget || action.code_editor ? null : action.node);
    },
  },
  click_box: {
    mutates: true,
    async afterRun(ctx) {
      await ctx.downloads.collect();
    },
    async run(ctx, action, page) {
      const { x, y } = resolveBoxCenter(action, page);
      await click(ctx, x, y);
    },
  },
  fill_box: {
    mutates: true,
    async run(ctx, action, page, text) {
      const { x, y } = resolveBoxCenter(action, page);
      await click(ctx, x, y);
      await sleep(50);
      await replaceText(ctx, text);
    },
  },
  press: {
    mutates: true,
    async run(ctx, action) {
      const key = String(action.key ?? "Enter");
      await ctx.page.keyboard.press(key);
    },
  },
};

function resolveBoxCenter(action: Action, page: Page): { x: number; y: number } {
  if (typeof action.x === "number" && typeof action.y === "number") {
    return { x: Math.round(action.x), y: Math.round(action.y) };
  }
  const box = action.box as { top?: number; bottom?: number; left?: number; right?: number } | undefined;
  if (
    !box ||
    typeof box.top !== "number" ||
    typeof box.bottom !== "number" ||
    typeof box.left !== "number" ||
    typeof box.right !== "number"
  ) {
    throw new PolicyError("click_box/fill_box requires valid normalized box or pixel coordinates");
  }
  const w = typeof page.w === "number" && page.w > 0 ? page.w : 1280;
  const h = typeof page.h === "number" && page.h > 0 ? page.h : 720;
  return {
    x: Math.round(((box.left + box.right) / 2) * w),
    y: Math.round(((box.top + box.bottom) / 2) * h),
  };
}

export async function dispatchAction(
  ctx: ActionContext,
  action: Action,
  page: Page,
  text: string | null,
): Promise<void> {
  const kind = String(action.kind);
  const handler = ACTION_HANDLERS[kind];
  // The page script, the tabs and the scans only make the kinds above.
  if (!handler) throw new PolicyError(`Unknown action kind ${kind}`);
  const point = handler.needsTarget ? await resolveClickTarget(ctx, action) : null;
  if (!handler.mutates) {
    await handler.run(ctx, action, page, text, point);
    return;
  }
  try {
    await handler.run(ctx, action, page, text, point);
  } catch (error) {
    if (error instanceof MutationUncertain) throw error;
    if (kind === "scroll_element" && error instanceof StalePage) throw error;
    throw new MutationUncertain(`${kind} was interrupted`);
  }
  await handler.afterRun?.(ctx);
}
