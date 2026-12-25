/**
 * Reports a page that closes itself (e.g. `window.close()`) through `onPageClosed`. Closes the Browser makes on purpose,
 * and closes after the browser itself is gone, are not reported.
 */

import type { BrowserContext, Browser as PlaywrightBrowser, Page as PlaywrightPage } from "playwright-core";
import { isBrowserResponsive } from "./responsive.ts";
import type { TabManager } from "./tabs.ts";
import type { PageClosedInfo } from "./types.ts";

export interface PageCloseOptions {
  /** The caller's `onPageClosed`; without it no page is watched. */
  report: ((info: PageClosedInfo) => void) | null;
  /** True once the Browser closes on purpose or its browser disconnects: no report is made after that. */
  stopped: () => boolean;
  browser: () => PlaywrightBrowser;
  tabs: TabManager;
}

export class PageCloseMonitor {
  private readonly options: PageCloseOptions;
  private readonly watchedPages = new WeakSet<object>();
  private readonly intentionallyClosingPages = new WeakSet<PlaywrightPage>();
  /** Reports still deferred: each settles when its report is made or dropped. */
  private readonly pending = new Set<Promise<void>>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly resolvers = new Set<() => void>();

  constructor(options: PageCloseOptions) {
    this.options = options;
  }

  /** Watches the pages of `context`, now and as they open, when a report is wanted. */
  watch(context: BrowserContext): void {
    if (!this.options.report) return;
    context.on("page", (page) => this.watchPage(context, page));
    for (const page of context.pages()) this.watchPage(context, page);
  }

  /** Drops every deferred report. */
  cancel(): void {
    for (const handle of this.timers) clearTimeout(handle);
    this.timers.clear();
    for (const resolve of [...this.resolvers]) resolve();
  }

  /** Waits for any deferred page-close notifications queued in the current event-loop turn. */
  async flush(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.all([...this.pending]);
    }
  }

  /** A close the Browser makes itself (closeTab) is not reported. */
  beginIntentionalClose(page: PlaywrightPage): void {
    this.intentionallyClosingPages.add(page);
  }

  endIntentionalClose(page: PlaywrightPage): void {
    this.intentionallyClosingPages.delete(page);
  }

  /** Reports a page closing itself, unless this Browser is closing on purpose. */
  private watchPage(context: BrowserContext, page: PlaywrightPage): void {
    if (this.watchedPages.has(page)) return;
    this.watchedPages.add(page);
    page.on("close", () => {
      if (this.options.stopped() || this.intentionallyClosingPages.has(page)) return;
      const closedUrl = page.url();
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const finish = () => {
        this.pending.delete(done);
        this.resolvers.delete(finish);
        resolveDone();
      };
      this.pending.add(done);
      this.resolvers.add(finish);
      // Defer past the SIGTERM/Browser.close target-detach window (~10-20ms in headless-shell)
      // and confirm via CDP roundtrip that the browser itself is still alive before emitting.
      const handle = setTimeout(() => {
        this.timers.delete(handle);
        void (async () => {
          try {
            if (!(await isBrowserResponsive(this.options.browser(), this.options.stopped))) return;
            const remainingTabs = this.options.tabs.openTabs(context).length;
            this.options.report?.({ url: closedUrl, remainingTabs });
          } finally {
            finish();
          }
        })();
      }, 25);
      this.timers.add(handle);
      handle.unref();
    });
  }
}
