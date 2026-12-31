/** Connecting to a browser that serves CDP: a `local` command, or a `remote` entry's address. */

import { connectCdp } from "../browser/connect.ts";
import type { DownloadStaging } from "../browser/downloads.ts";
import { Browser, type PageClosedInfo, type ViewChoice } from "../browser/index.ts";
import { SessionError } from "../core/errors.ts";
import { sleep } from "../core/format.ts";
import { startCdpRelay } from "../ipc/cdp-relay.ts";
import type { State } from "../storage/state.ts";

export interface Address {
  url: string;
  headers: Record<string, string>;
}

export interface Served {
  address: Address;
  /** The endpoint is shared by parallel sessions: a persistent session takes a fresh context of it. */
  shared?: boolean;
  compat: boolean;
  /** Drop repeated Target.attachedToTarget events through a localhost relay. */
  dedupe: boolean;
  /** The browser reads this machine's files. */
  sameHost: boolean;
  /** For a browser that cannot write into the download directory: where it saves first. */
  downloadStaging?: DownloadStaging | null;
}

/** One connection, given up at once when aborted: a browser that accepts and never answers would hold a shutdown up. */
async function connectOnce(address: Address, timeout: number, signal?: AbortSignal): Promise<void> {
  // A tab that never loads blocks a plain connection: let connectCdp close it and connect once more.
  const connected = connectCdp({ url: address.url, headers: address.headers, timeout }, () => {}).then((browser) =>
    browser.close(),
  );
  let giveUp = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    giveUp = () => reject(new Error("aborted"));
    signal?.addEventListener("abort", giveUp, { once: true });
  });
  try {
    await Promise.race([connected, aborted]);
  } finally {
    signal?.removeEventListener("abort", giveUp);
  }
}

/**
 * Waits until the address accepts a CDP connection, then ends that connection: the session's own comes later, and no
 * page exists yet for a browser to drop. No message here carries the address or a header: they may hold a key.
 */
export async function untilServing(
  label: string,
  address: Address,
  options: { startupMs: number; signal?: AbortSignal; dead?: () => boolean },
): Promise<void> {
  const deadline = performance.now() + options.startupMs;
  for (;;) {
    if (options.signal?.aborted) throw new SessionError(`${label} startup aborted`);
    const remaining = Math.ceil(deadline - performance.now());
    try {
      const timeout = Math.min(5000, Math.max(500, remaining));
      await connectOnce(address, timeout, options.signal);
      return;
    } catch {
      if (options.dead?.() || performance.now() > deadline) throw new SessionError(`${label} did not start`);
      await sleep(100);
    }
  }
}

export interface AttachOptions {
  state: State;
  url: string | null;
  view?: ViewChoice | null;
  onPageClosed?: (info: PageClosedInfo) => void;
  sessionId?: string;
  rememberTab?: boolean;
  /** true: take a fresh context of the shared endpoint for this session. */
  sharedContext?: boolean;
  onStuckTabsClosed?: (count: number) => void;
}

async function closeOtherTabs(browser: Browser): Promise<void> {
  for (const tab of (await browser.listTabs()).reverse()) if (!tab.active) await browser.closeTab(tab.index);
}

export async function attachServed(served: Served, options: AttachOptions): Promise<Browser> {
  const { state, url } = options;
  const relay = served.dedupe ? await startCdpRelay(served.address.url) : null;
  let browser: Browser | null = null;
  try {
    browser = await Browser.open(null, {
      endpoint: relay ? { ...served.address, url: relay.url } : served.address,
      freshContext: Boolean(served.shared && options.sharedContext),
      view: options.view ?? null,
      sessionId: options.sessionId,
      rememberTab: options.rememberTab,
      onStuckTabsClosed: options.onStuckTabsClosed,
      onPageClosed: options.onPageClosed,
      trackWindows: true, // Some of these open no second window for target=_blank or window.open: the log should say so
      compat: served.compat,
      sameHost: served.sameHost,
      newTabIfNone: true,
      downloadDir: state.download_dir ?? null,
      downloadStaging: served.downloadStaging,
      har: state.har?.path ?? null,
      harSkipStatic: Boolean(state.har?.skipStatic),
      viewport: state.headed ? null : (state.viewport ?? null), // A window keeps its own size.
    });
    // The tab's session and the browser-wide one: some browsers accept the second and block nothing with it.
    if (state.allowed_domains?.length) await browser.guardDocuments(state.allowed_domains);
    if (url) await browser.goto(url);
    // A saved profile may restore old tabs. A run that starts on an address owns one tab.
    if (url && state.saved_profile) await closeOtherTabs(browser);
  } catch (error) {
    await browser?.close().catch(() => {});
    await relay?.close();
    throw error;
  }
  if (relay) {
    const close = browser.close.bind(browser);
    browser.close = async () => {
      await close();
      await relay.close();
    };
  }
  return browser;
}
