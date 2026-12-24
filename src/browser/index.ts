/** Playwright launches an isolated Chrome or attaches to the session Chrome; observation and input go through one CDP session. */

import type {
  BrowserContext,
  CDPSession,
  Frame,
  Browser as PlaywrightBrowser,
  Page as PlaywrightPage,
} from "playwright-core";
import { sleep } from "../core/format.ts";
import type { Downloaded } from "../core/types.ts";
import { type Action, type Page, StalePage, type TextLine } from "../core/types.ts";
import type { StorageState } from "../storage/auth.ts";
import { dispatchAction } from "./actions/index.ts";
import { DownloadTracker } from "./downloads.ts";
import { FrameRegistry, frameOf } from "./frames.ts";
import { staleParts } from "./freshness.ts";
import { type HarResult, stopHar } from "./har.ts";
import { openAttachedBrowser, openThrowawayBrowser } from "./open.ts";
import { PendingTracker } from "./pending.ts";
import { inspectPoint, type PointInfo } from "./point.ts";
import { type ContextGuard, guardContextDocuments, guardDocuments } from "./request-guard.ts";
import {
  COMPAT,
  CONTEXTS,
  LIST_END,
  MAIN_LIST_SIGS,
  PAGE_CHECK,
  PAGE_CONTENT,
  ROWS,
  rowsScript,
  STATUS,
  TAKE_WINDOWS,
  TRACK_WINDOWS,
  UNSEEN,
} from "./scripts/index.ts";
import { SentTracker } from "./sent.ts";
import { settlePage } from "./settle.ts";
import { asset, READ_STATE, readState, type ViewChoice } from "./snapshot.ts";
import { readStorageState, restoreStorageState } from "./storage.ts";
import { TabManager } from "./tabs.ts";
import { type ConsoleEntry, type NetworkEntry, TelemetryTracker } from "./telemetry.ts";
import type { OpenOptions, PageCheck, PageClosedInfo } from "./types.ts";
import { DEFAULT_VIEWPORT, resolveViewport, type Viewport } from "./viewport.ts";

/** What Chrome and the Playwright protocol say when a navigation replaced the context under an evaluation. */
const NAVIGATED = /Execution context was destroyed|Cannot find context with specified id|Inspected target navigated/i;

export {
  asset,
  type ConsoleEntry,
  DEFAULT_VIEWPORT,
  type NetworkEntry,
  type OpenOptions,
  type PageCheck,
  type PageClosedInfo,
  type PointInfo,
  READ_STATE,
  resolveViewport,
  type ViewChoice,
  type Viewport,
};

export class Browser {
  view: ViewChoice | null;
  readonly attached: boolean;
  private keepsTab = true;
  private tracksWindows = false;
  private compat = false;
  private ownContext = false;
  private endpoint: NonNullable<OpenOptions["endpoint"]> | null = null;
  private contextGuard: ContextGuard | null = null;
  private browserCdp: CDPSession | null = null;
  private onPageClosed: ((info: PageClosedInfo) => void) | null = null;
  private closing = false;
  private browserDisconnected = false;
  private readonly watchedPages = new WeakSet<object>();
  private readonly intentionallyClosingPages = new WeakSet<PlaywrightPage>();
  private readonly pendingPageCloses = new Set<Promise<void>>();
  private readonly pendingPageCloseTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly pendingPageCloseResolvers = new Set<() => void>();
  private guarded: string[] | null = null;
  private viewport: { width: number; height: number } | null = null;
  private readonly downloads: DownloadTracker;
  private harPath: string | null = null;
  private readonly tabs: TabManager;
  private readonly sending = new SentTracker();
  private readonly pending = new PendingTracker();
  private readonly frameRegistry = new FrameRegistry();
  private readonly telemetry = new TelemetryTracker();
  browser!: PlaywrightBrowser;
  context!: BrowserContext;
  page!: PlaywrightPage;
  cdp!: CDPSession;

  private constructor(attached: boolean, options: OpenOptions) {
    this.attached = attached;
    this.view = options.view ?? null;
    this.downloads = new DownloadTracker(options.downloadDir ?? null, options.downloadStaging);
    this.tabs = new TabManager(options.sessionId);
  }

  /** Launch a throwaway Chrome for url, or attach to the session Chrome on port. */
  static async open(url: string | null = null, options: OpenOptions = {}): Promise<Browser> {
    const attached = (options.port ?? null) !== null || (options.endpoint ?? null) !== null;
    const instance = new Browser(attached, options);
    instance.onPageClosed = options.onPageClosed ?? null;
    instance.keepsTab = options.rememberTab ?? true;
    instance.tracksWindows = options.trackWindows ?? false;
    instance.compat = options.compat ?? false;
    instance.harPath = attached ? (options.har ?? null) : null;
    try {
      const watch = (ctx: BrowserContext) => instance.watchContext(ctx);
      const opened = instance.attached
        ? await openAttachedBrowser(
            url,
            options,
            instance.tabs,
            watch,
            async (cdp, w, h) => {
              await cdp.send("Emulation.setDeviceMetricsOverride", {
                width: w,
                height: h,
                deviceScaleFactor: 1,
                mobile: false,
              });
            },
            instance.attached,
            instance.keepsTab,
          )
        : await openThrowawayBrowser(url, options, watch);
      instance.browser = opened.browser;
      instance.context = opened.context;
      instance.page = opened.page;
      instance.cdp = opened.cdp;
      instance.ownContext = opened.ownContext;
      instance.contextGuard = opened.contextGuard;
      instance.browserCdp = opened.browserCdp;
      instance.endpoint =
        options.endpoint ?? (options.port != null ? { url: `http://127.0.0.1:${options.port}`, headers: {} } : null);
      opened.browser.on("disconnected", () => {
        if (!instance.closing) instance.browserDisconnected = true;
        instance.cancelPendingPageCloses();
      });
      instance.watchPageCloses();
      if (options.downloadStaging) {
        // A shared browser's session has a context of its own, which the download folder has to name.
        const contextId = opened.ownContext
          ? (await opened.cdp.send("Target.getTargetInfo")).targetInfo.browserContextId
          : undefined;
        await instance.downloads.stage(opened.browser, () => instance.page, contextId);
      }
      return instance;
    } catch (error) {
      await instance.close();
      throw error;
    }
  }

  private watchContext(context: BrowserContext): void {
    this.downloads.allow(context);
    this.sending.watch(context);
    this.pending.watch(context);
    this.telemetry.watch(context);
  }

  private watchPageCloses(): void {
    if (!this.onPageClosed) return;
    const context = this.context;
    context.on("page", (page) => this.watchPageClose(context, page));
    for (const page of context.pages()) this.watchPageClose(context, page);
  }

  private cancelPendingPageCloses(): void {
    for (const handle of this.pendingPageCloseTimers) clearTimeout(handle);
    this.pendingPageCloseTimers.clear();
    for (const resolve of [...this.pendingPageCloseResolvers]) resolve();
  }

  private async isBrowserResponsive(): Promise<boolean> {
    if (this.closing || this.browserDisconnected || !this.browser?.isConnected()) return false;
    if (typeof this.browser.newBrowserCDPSession !== "function") return true;
    let cdp: CDPSession | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const probe = (async () => {
        const session = await this.browser.newBrowserCDPSession();
        if (timedOut) {
          await session.detach().catch(() => {});
          return;
        }
        cdp = session;
        await session.send("Browser.getVersion");
      })();
      probe.catch(() => {});
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error("CDP probe timed out"));
        }, 200);
        timer.unref();
      });
      await Promise.race([probe, timeout]);
      return !this.closing && !this.browserDisconnected && Boolean(this.browser?.isConnected());
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
      await cdp?.detach().catch(() => {});
    }
  }

  /** Reports a page closing itself (e.g. `window.close()`), unless this Browser is closing on purpose. */
  private watchPageClose(context: BrowserContext, page: PlaywrightPage): void {
    if (this.watchedPages.has(page)) return;
    this.watchedPages.add(page);
    page.on("close", () => {
      if (this.closing || this.browserDisconnected || this.intentionallyClosingPages.has(page)) return;
      const closedUrl = page.url();
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const finish = () => {
        this.pendingPageCloses.delete(done);
        this.pendingPageCloseResolvers.delete(finish);
        resolveDone();
      };
      this.pendingPageCloses.add(done);
      this.pendingPageCloseResolvers.add(finish);
      // Defer past the SIGTERM/Browser.close target-detach window (~10-20ms in headless-shell)
      // and confirm via CDP roundtrip that the browser itself is still alive before emitting.
      const handle = setTimeout(() => {
        this.pendingPageCloseTimers.delete(handle);
        void (async () => {
          try {
            if (!(await this.isBrowserResponsive())) return;
            const remainingTabs = this.tabs.openTabs(context).length;
            this.onPageClosed?.({ url: closedUrl, remainingTabs });
          } finally {
            finish();
          }
        })();
      }, 25);
      this.pendingPageCloseTimers.add(handle);
      handle.unref();
    });
  }

  /** Waits for any deferred page-close notifications queued in the current event-loop turn. */
  async flushPendingPageCloses(): Promise<void> {
    while (this.pendingPageCloses.size > 0) {
      await Promise.all([...this.pendingPageCloses]);
    }
  }

  /** True when the browser is still connected and at least one non-placeholder tab is open. */
  hasOpenTabs(): boolean {
    return Boolean(this.browser?.isConnected()) && this.tabs.openTabs(this.context).length > 0;
  }

  /** True when the browser disconnected without our own `Browser.close()` (e.g. crash or external kill). */
  disconnectedUnexpectedly(): boolean {
    return this.browserDisconnected || (!this.closing && Boolean(this.browser) && !this.browser.isConnected());
  }

  getConsoleMessages(filter?: string): ConsoleEntry[] {
    return this.telemetry.consoleMessages(filter);
  }

  getNetworkRequests(filter?: string): NetworkEntry[] {
    return this.telemetry.networkRequests(filter);
  }

  listTabs(): Promise<{ index: number; active: boolean; url: string; title: string }[]> {
    return this.tabs.listTabs(this.context, this.page);
  }

  async openTab(url?: string): Promise<void> {
    const opened = await this.tabs.openTab(this.context, this.attached, this.keepsTab, url, (cdp) =>
      this.prepareTab(cdp),
    );
    this.page = opened.page;
    this.cdp = opened.cdp;
  }

  async closeTab(index?: number): Promise<boolean> {
    const res = await this.tabs.closeTab(
      this.context,
      this.page,
      this.attached,
      this.keepsTab,
      index,
      (page) => {
        this.intentionallyClosingPages.add(page);
      },
      (page) => {
        this.intentionallyClosingPages.delete(page);
      },
    );
    if (res.next) await this.moveTo(res.next);
    return res.closed;
  }

  /**
   * allowed_domains for a browser a definition serves. A later call replaces the hosts. The browser as a whole is guarded,
   * which reaches the windows a page opens, and so is the tab the run is on: some browsers accept the first and
   * block nothing with it (Obscura 0.2.8).
   */
  async guardDocuments(allow: string[]): Promise<void> {
    if (this.guarded !== null) {
      this.guarded = allow;
      return;
    }
    if (this.ownContext && this.endpoint) {
      this.guarded = allow;
      try {
        this.contextGuard ??= await guardContextDocuments(this.endpoint, this.cdp, () => this.guarded ?? []);
      } catch (error) {
        this.guarded = null;
        throw error;
      }
      return;
    }
    this.guarded = allow;
    await guardDocuments(this.cdp, () => this.guarded ?? []);
    let session: CDPSession | null = null;
    try {
      session = await this.browser.newBrowserCDPSession();
      await guardDocuments(session, () => this.guarded ?? []);
      // Kept, not detached here: Fetch stays on only while this session is attached. close() detaches it.
      this.browserCdp = session;
    } catch {
      // No browser-wide session, or no Fetch on it: the tab's guard is what there is.
      await session?.detach().catch(() => {});
    }
  }

  /** Gives a tab's session what setViewport and guardDocuments put on the first one. */
  private async prepareTab(cdp: CDPSession): Promise<void> {
    if (this.guarded && !this.contextGuard) await guardDocuments(cdp, () => this.guarded ?? []);
    if (this.viewport) await this.emulate(cdp, this.viewport);
  }

  private async moveTo(tab: { page: PlaywrightPage; cdp: CDPSession }): Promise<void> {
    await this.prepareTab(tab.cdp);
    this.page = tab.page;
    this.cdp = tab.cdp;
  }

  private async emulate(cdp: CDPSession, size: { width: number; height: number }): Promise<void> {
    await cdp.send("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: 1, mobile: false });
  }

  /** Writes the HAR now. null: nothing is being recorded. close() does this too. */
  async stopHar(): Promise<HarResult | null> {
    const path = this.harPath;
    this.harPath = null;
    return path && this.context ? await stopHar(this.context, path) : null;
  }

  takeDownloads(): Downloaded[] {
    return this.downloads.take();
  }

  storageState(): Promise<StorageState> {
    return readStorageState(this.context, this.tabs.openTabs(this.context));
  }

  restore(state: StorageState, url: string): Promise<string[]> {
    return restoreStorageState(this.context, this.page, (expr) => this.evaluate(expr), state, url);
  }

  get version(): string {
    return this.browser.version();
  }

  // biome-ignore lint/suspicious/noExplicitAny: CDP methods and results are untyped here.
  call(method: string, params: Record<string, unknown> = {}): Promise<any> {
    // biome-ignore lint/suspicious/noExplicitAny: see above.
    return this.cdp.send(method as any, params);
  }

  /** Makes a served engine report the same page geometry as Chrome. */
  async setViewport(width = DEFAULT_VIEWPORT.width, height = DEFAULT_VIEWPORT.height): Promise<void> {
    this.viewport = { width, height };
    await this.emulate(this.cdp, this.viewport);
  }

  /** Read-only evaluation. A navigation in progress surfaces as StalePage. */
  // biome-ignore lint/suspicious/noExplicitAny: page values are untyped JSON.
  async evaluate(expression: string, options: { awaitPromise?: boolean } = {}): Promise<any> {
    let response: { exceptionDetails?: unknown; result?: { value?: unknown } };
    try {
      response = await this.call("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: options.awaitPromise ?? false,
      });
    } catch (error) {
      // Only a navigation makes the observation stale. A closed browser or a dropped connection is not, and retrying
      // it would end as "Page did not settle", so it surfaces as it is.
      if (error instanceof Error && NAVIGATED.test(error.message))
        throw new StalePage("Document changed during evaluation");
      throw error;
    }
    if (response.exceptionDetails) throw new StalePage("Document changed during evaluation");
    return response.result?.value ?? null;
  }

  /** The page's frames, the main one first. For tests. */
  frames(): Frame[] {
    return this.page.frames();
  }

  // biome-ignore lint/suspicious/noExplicitAny: page values are untyped JSON.
  private evaluateFor(node: unknown, expression: string): Promise<any> {
    return this.frameRegistry.evaluateFor(this.page, node, expression, (expr) => this.evaluate(expr));
  }

  private async ensureOpenTab(): Promise<void> {
    const left = await this.tabs.leaveClosedTab(this.context, this.page, this.attached, this.keepsTab);
    if (left) {
      await this.cdp?.detach().catch(() => {});
      await this.moveTo(left);
    }
  }

  async observe(): Promise<Page> {
    await this.ensureOpenTab();
    for (let i = 0; i < 10; i++) {
      let state: Page | null;
      try {
        await settlePage(this.page, this.pending, (expr, opts) => this.evaluate(expr, opts));
        if (!this.tracksWindows && (await this.tabs.awaitNewTabs(this.context))) {
          await settlePage(this.page, this.pending, (expr, opts) => this.evaluate(expr, opts));
        }
        if (this.compat) await this.evaluate(COMPAT);
        if (this.tracksWindows) await this.evaluate(TRACK_WINDOWS);
        state = await this.evaluate(readState(this.view));
        if (state !== null) {
          state.status = await this.evaluate(STATUS);
          await this.frameRegistry.observe(this.page, state, this.view, this.compat);
          await this.tabs.offerTabs(this.context, this.page, state);
        }
      } catch (error) {
        if (!(error instanceof StalePage)) throw error;
        state = null;
      }
      if (state !== null) return state;
      await sleep(20);
    }
    throw new StalePage("Page did not settle");
  }

  async fresh(page: Page, action: Action | null = null): Promise<boolean> {
    return (await this.staleParts(page, action)).length === 0;
  }

  /** What differs from the observation: nothing when fresh. The parts are named for the run log only. */
  staleParts(page: Page, action: Action | null = null): Promise<string[]> {
    return staleParts(
      { evaluate: (expr) => this.evaluate(expr), evaluateFor: (node, expr) => this.evaluateFor(node, expr) },
      page,
      action,
    );
  }

  /** The text around observed elements, by node. Read-only. */
  async contexts(nodes: number[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const no of new Set(nodes.map(frameOf))) {
      const own = nodes.filter((n) => frameOf(n) === no);
      Object.assign(out, (await this.evaluateFor(own[0], `${CONTEXTS}(${JSON.stringify(own)})`)) ?? {});
    }
    return out;
  }

  async goto(url: string): Promise<void> {
    await this.ensureOpenTab();
    await this.page.goto(url, { waitUntil: "load" });
  }

  async textLines(): Promise<TextLine[] | null> {
    return (await this.evaluate(readState({ ...this.view, lines: true })))?.lines ?? null;
  }

  async rows(knownSigs: string[] = []): Promise<string[]> {
    return (await this.evaluate(knownSigs.length ? rowsScript(knownSigs) : ROWS)) ?? [];
  }

  async mainListSigs(): Promise<string[]> {
    return (await this.evaluate(MAIN_LIST_SIGS)) ?? [];
  }

  async pageContent(): Promise<string | null> {
    return (await this.evaluate(PAGE_CONTENT)) ?? null;
  }

  async listEnd(): Promise<number | null> {
    return (await this.evaluate(LIST_END)) ?? null;
  }

  /** Execute once. StalePage means nothing happened; MutationUncertain means do not retry. */
  async act(action: Action, page: Page, text: string | null = null): Promise<void> {
    const changed = await this.staleParts(page, action);
    if (changed.length) throw new StalePage("Page changed since this decision", changed);
    this.sending.reset();
    await dispatchAction(
      {
        page: this.page,
        frames: this.frameRegistry,
        downloads: this.downloads,
        compat: this.compat,
        evaluate: (expr) => this.evaluate(expr),
        evaluateFor: (node, expr) => this.evaluateFor(node, expr),
        call: (method, params) => this.call(method, params),
        switchTab: async (tabAction, tabPage) => {
          const switched = await this.tabs.switchTab(
            this.context,
            this.page,
            this.cdp,
            tabAction,
            tabPage,
            this.attached,
            this.keepsTab,
          );
          await this.moveTo(switched);
        },
      },
      action,
      page,
      text,
    );
  }

  async sentRequest(): Promise<boolean> {
    return this.sending.any;
  }

  async check(): Promise<PageCheck> {
    return await this.evaluate(PAGE_CHECK);
  }

  async unseen(): Promise<Record<string, number>> {
    return (await this.evaluate(UNSEEN)) ?? {};
  }

  async ignoredWindows(): Promise<string[]> {
    return this.tracksWindows ? ((await this.evaluate(TAKE_WINDOWS)) ?? []) : [];
  }

  async screenshot(): Promise<Buffer> {
    const response = await this.call("Page.captureScreenshot", { format: "png" });
    return Buffer.from(response.data, "base64");
  }

  async screenshotJpeg(quality = 70): Promise<string> {
    const response = await this.call("Page.captureScreenshot", { format: "jpeg", quality });
    return String(response.data ?? "");
  }

  inspectPoint(x: number, y: number): Promise<PointInfo | null> {
    return inspectPoint((expr) => this.evaluate(expr), x, y);
  }

  async close(): Promise<void> {
    try {
      await this.stopHar();
    } finally {
      this.closing = true;
      this.cancelPendingPageCloses();
      if (this.browser) {
        // Closing the connection ends its sessions. While one intercepts requests, detaching it first makes Lightpanda 1.1.0
        // nightly answer out of turn, and Playwright ends the process on that. A context made for this session alone is
        // closed as a context: the endpoint and the sessions sharing it are not this session's to end.
        if (this.ownContext) await this.context?.close().catch(() => {});
        else if (this.attached && !this.guarded) await this.cdp?.detach().catch(() => {});
        this.contextGuard?.close();
        this.contextGuard = null;
        await this.browser.close().catch(() => {});
        // After close: an attached browser outlives the connection, and its guard must go with this session.
        await this.browserCdp?.detach().catch(() => {});
        this.browserCdp = null;
      }
    }
  }
}
