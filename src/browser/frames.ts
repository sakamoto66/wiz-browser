/**
 * Iframe support: elements inside frames are observed in place, one snapshot per visible frame.
 * A node id encodes its frame: frame number * FRAME_BASE + the frame's own snapshot id (main page is 0).
 * The number is kept in the frame's own document, so a later command (another process) finds the same frame by it.
 */

import type { Frame, Page as PlaywrightPage } from "playwright-core";
import { type Action, type Page, StalePage } from "../core/types.ts";
import { Answers } from "./answers.ts";
import { COMPAT, MIN_FRAME_SIDE } from "./scripts/index.ts";
import { readState, type ViewChoice } from "./snapshot.ts";

const FRAME_BASE = 1_000_000;
const MAX_FRAMES = 8;
const FRAME_TEXT_LIMIT = 1500;
/** How long a frame may take to say its number. Its page has already been given time to load by then. */
const FRAME_ANSWER_MS = 3000;
/** How long one evaluation, or the whole reading of a frame, may take. */
const FRAME_WORK_MS = 10_000;
const READ_FRAME_NO = "window.__browserLab?.frameNo ?? null";

export function frameOf(node: unknown): number {
  return Number.isInteger(node) ? Math.floor((node as number) / FRAME_BASE) : 0;
}

const seedFrame = (no: number) =>
  `(() => { const c = (window.__browserLab ||= {ids: new WeakMap(), nodes: new Map(), next: 1}); ` +
  `c.frameNo = ${no}; if (c.next < ${no * FRAME_BASE}) c.next = ${no * FRAME_BASE}; })()`;

/** A point of a frame's viewport in the main page's viewport, or why it cannot be clicked there. */
export type FramePoint = { x: number; y: number } | { reason: "hidden" | "outside" | "covered"; cover?: string };

const childFrames = (page: PlaywrightPage) => {
  const main = page.mainFrame();
  return page.frames().filter((f) => f !== main && !f.isDetached());
};

export class FrameRegistry {
  private readonly frameNos = new Map<Frame, number>();
  private readonly framesByNo = new Map<number, Frame>();
  private readonly answers = new Answers<Frame>();

  /** The number the frame's document holds; null when it has none, undefined when it does not answer. */
  private async documentNo(frame: Frame): Promise<number | null | undefined> {
    const no = await this.answers.within(frame, FRAME_ANSWER_MS, () => frame.evaluate(READ_FRAME_NO).catch(() => null));
    if (no === undefined) return undefined;
    return Number.isInteger(no) && (no as number) > 0 ? (no as number) : null;
  }

  private remember(frame: Frame, no: number): number {
    this.frameNos.set(frame, no);
    this.framesByNo.set(no, frame);
    return no;
  }

  /**
   * The frame's number: the one its document holds, else the one this process gave the frame, else the smallest
   * that no frame's document holds and this process has not given out.
   */
  private frameNo(frame: Frame, held: Map<Frame, number | null | undefined>): number {
    const taken = new Set(held.values());
    const own = held.get(frame) ?? this.frameNos.get(frame);
    if (own !== undefined && (held.get(frame) === own || !taken.has(own))) return this.remember(frame, own);
    let no = 1;
    while (taken.has(no) || this.framesByNo.has(no)) no++;
    held.set(frame, no);
    return this.remember(frame, no);
  }

  /** The page's frame of this number, also when another process numbered it. */
  private async find(page: PlaywrightPage, no: number): Promise<Frame | undefined> {
    const known = this.framesByNo.get(no);
    if (known && !known.isDetached() && known.page() === page) return known;
    const frames = childFrames(page);
    const held = await Promise.all(frames.map((frame) => this.documentNo(frame)));
    const matches = frames.filter((_, i) => held[i] === no);
    // Two documents with one number cannot be told apart: neither is used.
    const [match] = matches;
    if (!match || matches.length > 1) return undefined;
    this.remember(match, no);
    return match;
  }

  /** The frame evaluateFor last used for this number. */
  get(no: number): Frame | undefined {
    return this.framesByNo.get(no);
  }

  /** Evaluates in the frame the node belongs to. Null when that frame is gone. */
  async evaluateFor(
    page: PlaywrightPage,
    node: unknown,
    expression: string,
    // biome-ignore lint/suspicious/noExplicitAny: page values are untyped JSON.
    evalMain: (expression: string) => Promise<any>,
    // biome-ignore lint/suspicious/noExplicitAny: page values are untyped JSON.
  ): Promise<any> {
    const no = frameOf(node);
    if (no === 0) return evalMain(expression);
    const frame = await this.find(page, no);
    if (!frame) return null;
    let value: unknown;
    try {
      value = await this.answers.within(frame, FRAME_WORK_MS, async () => (await frame.evaluate(expression)) ?? null);
    } catch {
      throw new StalePage("Document changed during evaluation");
    }
    if (value === undefined) throw new StalePage("Frame does not answer", ["frame_silent"]);
    return value;
  }

  /** Where a frame's own viewport starts, in the main page's viewport; null when it has no size. */
  async offset(frame: Frame): Promise<{ x: number; y: number } | null> {
    const element = await frame.frameElement().catch(() => null);
    if (element) {
      try {
        const box = await element.boundingBox();
        if (!box || box.width < MIN_FRAME_SIDE || box.height < MIN_FRAME_SIDE) return null;
        const [left, top] = await element.evaluate((e) => [(e as Element).clientLeft, (e as Element).clientTop]);
        return { x: box.x + left, y: box.y + top };
      } catch {
        return null;
      } finally {
        await element.dispose().catch(() => {});
      }
    }
    const parent = frame.parentFrame();
    if (!parent || parent.isDetached()) return null;
    const url = frame.url();
    try {
      return await parent.evaluate(
        ([targetUrl, minSide]) => {
          const frames = [...document.querySelectorAll("iframe,frame")];
          const visible = frames.filter((f) => {
            const r = f.getBoundingClientRect();
            return r.width >= minSide && r.height >= minSide;
          });
          const match =
            visible.find((f) => {
              try {
                return (f as HTMLIFrameElement).contentWindow?.location?.href === targetUrl;
              } catch {
                return false;
              }
            }) ??
            visible.find((f) => {
              const src = f.getAttribute("src");
              if (!src) return false;
              try {
                return new URL(src, document.baseURI).href === targetUrl;
              } catch {
                return false;
              }
            }) ??
            (visible.length === 1 ? visible[0] : null);
          if (!match) return null;
          const r = match.getBoundingClientRect();
          return { x: r.x + match.clientLeft, y: r.y + match.clientTop };
        },
        [url, MIN_FRAME_SIDE] as const,
      );
    } catch {
      return null;
    }
  }

  /**
   * Where a point of the frame's viewport is in the main page, checked at each level: the frame must be what is there,
   * not something of its parent page lying over it or a part its parent clips.
   */
  async toPage(frame: Frame, point: { x: number; y: number }): Promise<FramePoint> {
    let at = point;
    for (let current: Frame | null = frame; current?.parentFrame(); current = current.parentFrame()) {
      const element = await current.frameElement().catch(() => null);
      if (!element) {
        // An engine that cannot name the frame's element: only the place is known.
        const offset = await this.offset(current);
        if (!offset) return { reason: "hidden" };
        at = { x: at.x + offset.x, y: at.y + offset.y };
        continue;
      }
      let found: FramePoint;
      try {
        found = await element.evaluate((node, inner): FramePoint => {
          const e = node as HTMLElement;
          const r = e.getBoundingClientRect();
          if (!r.width || !r.height || !e.offsetWidth || !e.offsetHeight) return { reason: "hidden" };
          const style = getComputedStyle(e);
          // A transform or zoom changes the drawn size, and the frame's content is drawn inside its border and padding.
          const x = r.x + ((e.clientLeft + Number.parseFloat(style.paddingLeft) + inner.x) * r.width) / e.offsetWidth;
          const y = r.y + ((e.clientTop + Number.parseFloat(style.paddingTop) + inner.y) * r.height) / e.offsetHeight;
          const top = (e.getRootNode() as Document | ShadowRoot).elementFromPoint(x, y);
          if (top === e) return { x, y };
          if (!top) return { reason: "outside" };
          const lab = (window as { __browserLab?: { cover?(x: number, y: number): string } }).__browserLab;
          return { reason: "covered", cover: lab?.cover?.(x, y) ?? `a ${top.tagName.toLowerCase()}` };
        }, at);
      } catch {
        return { reason: "hidden" };
      } finally {
        await element.dispose().catch(() => {});
      }
      if ("reason" in found) return found;
      at = found;
    }
    return at;
  }

  /** Reads one frame: seeds it, observes it, and says whether it sits directly in the main frame. */
  private async readFrame(
    frame: Frame,
    main: Frame,
    view: ViewChoice | null,
    compat: boolean,
    held: Map<Frame, number | null | undefined>,
  ): Promise<{ no: number; inner: Page; direct: boolean } | { skip: string }> {
    try {
      if (!(await this.offset(frame))) return { skip: "no_size" };
      const no = this.frameNo(frame, held);
      await frame.evaluate(seedFrame(no));
      if (compat) await frame.evaluate(COMPAT);
      const inner = (await frame.evaluate(readState(view))) as Page | null;
      if (!inner) return { skip: "no_page" };
      return { no, inner, direct: frame.parentFrame() === main };
    } catch {
      return { skip: "error" };
    }
  }

  /** Appends elements of visible frames to the page's own actions, before scroll and wait controls. */
  async observe(page: PlaywrightPage, state: Page, view: ViewChoice | null, compat: boolean): Promise<void> {
    const main = page.mainFrame();
    const frames = childFrames(page);
    // Every number already in use is read first, so a frame earlier in the page does not take a later one's.
    const held = new Map(await Promise.all(frames.map(async (f) => [f, await this.documentNo(f)] as const)));
    const added: Action[] = [];
    const keys: Record<string, unknown> = {};
    const markers: Record<string, unknown> = {};
    const skipped: Record<string, number> = {};
    const skip = (reason: string) => {
      skipped[reason] = (skipped[reason] ?? 0) + 1;
    };
    let direct = 0;
    for (const frame of frames) {
      if (Object.keys(keys).length >= MAX_FRAMES) {
        skip("over_limit");
        continue;
      }
      const read = await this.answers.within(frame, FRAME_WORK_MS, () =>
        this.readFrame(frame, main, view, compat, held),
      );
      if (!read) {
        skip("no_answer");
        continue;
      }
      if ("skip" in read) {
        skip(read.skip);
        continue;
      }
      const { no, inner } = read;
      keys[String(no)] = inner.page_key;
      markers[String(no)] = inner.marker;
      Object.assign(state.guards, inner.guards);
      for (const action of inner.actions) {
        if (["scroll", "scroll_element", "wait", "tab"].includes(action.kind)) continue;
        added.push({ ...action, frame: no, region: `frame_${no}` });
      }
      const text = String(inner.text ?? "")
        .trim()
        .slice(0, FRAME_TEXT_LIMIT);
      if (text) state.text = `${state.text}\n[frame ${no}] ${text}`;
      if (read.direct) direct++;
    }
    if (frames.length) {
      state.frames_log = { found: frames.length, read: Object.keys(keys).length, elements: added.length, skipped };
    }
    if (!added.length && !Object.keys(keys).length) return;
    state.frame_keys = keys;
    state.frame_markers = markers;
    const at = state.actions.findIndex((a: Action) => ["scroll", "wait"].includes(a.kind));
    state.actions.splice(at < 0 ? state.actions.length : at, 0, ...added);
    let n = 0;
    for (const action of state.actions) if (/^e\d+$/.test(action.id)) action.id = `e${++n}`;
    if (state.status?.unseen) state.status.unseen.frames = Math.max(0, state.status.unseen.frames - direct);
  }
}
