/** Browser launch (throwaway Chrome) and CDP attach (local port or remote endpoint) helpers. */

import {
  type BrowserContext,
  type CDPSession,
  chromium,
  type Browser as PlaywrightBrowser,
  type Page as PlaywrightPage,
} from "playwright-core";
import { connectCdp } from "./connect.ts";
import { startHar, stopHar } from "./har.ts";
import { type ContextGuard, guardContextDocuments, guardDocuments } from "./request-guard.ts";
import type { TabManager } from "./tabs.ts";
import type { OpenOptions } from "./types.ts";
import { resolveViewport } from "./viewport.ts";

export interface OpenedBrowser {
  browser: PlaywrightBrowser;
  context: BrowserContext;
  page: PlaywrightPage;
  cdp: CDPSession;
  /** True when this session created the context for itself: closing it must not close a shared default one. */
  ownContext: boolean;
  /** Context-scoped allowed_domains guard on a shared CDP endpoint, when active. */
  contextGuard: ContextGuard | null;
  /** The browser-wide session carrying the document guard, when one was made. The Browser detaches it on close. */
  browserCdp: CDPSession | null;
}

async function selectRunTab(context: BrowserContext, tabs: TabManager, fresh: boolean): Promise<PlaywrightPage> {
  if (!fresh) return await tabs.rememberedTab(context);
  // A saved profile may restore old tabs. The run owns exactly one fresh tab.
  const stale = tabs.openTabs(context);
  const page = await context.newPage();
  for (const old of stale) await old.close();
  return page;
}

/** Connects to a running Chrome, by CDP URL or local port, and prepares its tab. */
export async function openAttachedBrowser(
  url: string | null,
  options: OpenOptions,
  tabs: TabManager,
  watchContext: (context: BrowserContext) => void,
  setViewport: (cdp: CDPSession, w: number, h: number) => Promise<void>,
  attached: boolean,
  keepsTab: boolean,
): Promise<OpenedBrowser> {
  const endpoint = options.endpoint ?? null;
  const resolvedEndpoint = endpoint ?? { url: `http://127.0.0.1:${options.port}`, headers: {} };
  const browser = await connectCdp(resolvedEndpoint, options.onStuckTabsClosed, options.sameHost);
  let cdp: CDPSession | undefined;
  let context: BrowserContext | undefined;
  let ownContext = false;
  let harStarted = false;
  let contextGuard: ContextGuard | null = null;
  let browserCdp: CDPSession | null = null;
  try {
    if (options.freshContext) {
      context = await browser.newContext(options.viewport ? { viewport: { ...options.viewport } } : undefined);
      ownContext = true;
    } else {
      context = browser.contexts()[0] ?? (await browser.newContext());
    }
    await tabs.findPlaceholder(context);
    if (options.har) {
      await startHar(context, options.har, options.harSkipStatic); // Before anything is asked for.
      harStarted = true;
    }
    const none = options.newTabIfNone && tabs.openTabs(context).length === 0;
    const page = none ? await context.newPage() : await selectRunTab(context, tabs, Boolean(url));
    cdp = await context.newCDPSession(page);
    if (options.allowedDomains?.length) {
      const allow = options.allowedDomains;
      if (ownContext) {
        contextGuard = await guardContextDocuments(resolvedEndpoint, cdp, () => allow);
      } else {
        browserCdp = await browser.newBrowserCDPSession();
        await guardDocuments(browserCdp, () => allow); // Before any page opens.
      }
    }
    if (options.viewport) await setViewport(cdp, options.viewport.width, options.viewport.height);
    watchContext(context);
    if (url) await page.goto(url, { waitUntil: "load" });
    await tabs.rememberTab(context, page, attached, keepsTab);
    return { browser, context, page, cdp, ownContext, contextGuard, browserCdp };
  } catch (error) {
    if (harStarted && options.har && context) await stopHar(context, options.har).catch(() => {});
    contextGuard?.close();
    if (ownContext) await context?.close().catch(() => {});
    else if (attached) await cdp?.detach().catch(() => {});
    await browserCdp?.detach().catch(() => {});
    await browser.close().catch(() => {});
    throw error;
  }
}

/** Launches an isolated throwaway Chrome. Never point this at a signed-in profile. */
export async function openThrowawayBrowser(
  url: string | null,
  options: OpenOptions,
  watchContext: (context: BrowserContext) => void,
): Promise<OpenedBrowser> {
  const viewport = options.viewport ?? resolveViewport();
  const browser = await chromium.launch({ channel: "chrome", headless: options.headless ?? true });
  try {
    const context = await browser.newContext({ viewport: { ...viewport } });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    watchContext(context);
    if (url) await page.goto(url, { waitUntil: "load" });
    return { browser, context, page, cdp, ownContext: false, contextGuard: null, browserCdp: null };
  } catch (error) {
    await browser.close().catch(() => {});
    throw error;
  }
}
