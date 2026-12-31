/**
 * `allowed_domains` enforcement for one Browser: which hosts documents may load from, and the CDP sessions that
 * intercept them.
 */

import type { CDPSession, Browser as PlaywrightBrowser } from "playwright-core";
import { settleWithin } from "./har.ts";
import { type ContextGuard, guardContextDocuments, guardDocuments } from "./request-guard.ts";
import type { OpenOptions } from "./types.ts";

interface GuardTarget {
  ownContext: boolean;
  endpoint: NonNullable<OpenOptions["endpoint"]> | null;
  cdp: CDPSession;
  browser: PlaywrightBrowser;
}

export class DocumentGuards {
  private hosts: string[] | null = null;
  private context: ContextGuard | null = null;
  private browserCdp: CDPSession | null = null;

  /** Takes over what opening the browser already put on it. */
  adopt(context: ContextGuard | null, browserCdp: CDPSession | null): void {
    this.context = context;
    this.browserCdp = browserCdp;
  }

  /** True once a list of hosts is in force, even an empty one. */
  get active(): boolean {
    return this.hosts !== null;
  }

  /**
   * allowed_domains for a browser a definition serves. A later call replaces the hosts. The browser as a whole is
   * guarded, which reaches the windows a page opens, and so is the tab the run is on: some browsers accept the first
   * and block nothing with it (Obscura 0.2.8).
   */
  async allow(allow: string[], { ownContext, endpoint, cdp, browser }: GuardTarget): Promise<void> {
    if (this.hosts !== null) {
      this.hosts = allow;
      return;
    }
    const hosts = () => this.hosts ?? [];
    if (ownContext && endpoint) {
      this.hosts = allow;
      try {
        this.context ??= await guardContextDocuments(endpoint, cdp, hosts);
      } catch (error) {
        this.hosts = null;
        throw error;
      }
      return;
    }
    this.hosts = allow;
    try {
      await guardDocuments(cdp, hosts);
    } catch (error) {
      // Nothing is intercepting: a later call has to put the guard on, not only replace the list.
      this.hosts = null;
      throw error;
    }
    let session: CDPSession | null = null;
    try {
      session = await browser.newBrowserCDPSession();
      await guardDocuments(session, hosts);
      // Kept, not detached here: Fetch stays on only while this session is attached. release() detaches it.
      this.browserCdp = session;
    } catch {
      // No browser-wide session, or no Fetch on it: the tab's guard is what there is.
      await session?.detach().catch(() => {});
    }
  }

  /** Puts the tab's guard on a new tab, unless a context guard already covers it. */
  async prepareTab(cdp: CDPSession): Promise<void> {
    if (this.hosts && !this.context) await guardDocuments(cdp, () => this.hosts ?? []);
  }

  /** Drops the guards while the CDP connection is still open. */
  async release(): Promise<void> {
    this.context?.close();
    this.context = null;
    await settleWithin(this.browserCdp?.detach(), 3_000);
    this.browserCdp = null;
  }
}
