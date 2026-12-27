/** Public option and check interfaces for `Browser`. */

import type { DownloadStaging } from "./downloads.ts";
import type { ViewChoice } from "./snapshot.ts";
import type { Viewport } from "./viewport.ts";

/** What a run log needs to tell a block from a page that did not load. */
export interface PageCheck {
  http_status: number | null; // The main document's status; null when the browser records none (about:blank).
  title: string;
  challenge: string[];
  text_chars: number; // Visible text length; near 0 is a blank or still-loading page.
}

/** Info passed to `onPageClosed` when a non-browser-initiated page close occurs. */
export interface PageClosedInfo {
  url: string;
  /** Number of open tabs remaining in the context after this page closed. */
  remainingTabs: number;
}

export interface OpenOptions {
  headless?: boolean;
  /** Attach to the session Chrome on this port instead of launching a throwaway one. */
  port?: number | null;
  /** With port: close tabs that never loaded when they time the connection out, say how many, and connect once more. */
  onStuckTabsClosed?: (count: number) => void;
  /** Called when a page closes itself (not via `Browser.close` or `Browser.closeTab`). */
  onPageClosed?: (info: PageClosedInfo) => void;
  /** Attach to a Chrome on another host (Browser Run) by its CDP URL, with the headers it asks for. Instead of port. */
  endpoint?: { url: string; headers: Record<string, string>; timeout?: number } | null;
  /**
   * With endpoint: give this session its own new context instead of the browser's default one, so several sessions
   * can share one CDP endpoint in parallel. Falls back to the default context when the browser refuses a new one.
   */
  freshContext?: boolean;
  /** Claude's choice of regions to focus on or skip when observing. */
  view?: ViewChoice | null;
  /** Keep the current tab in the session's tab file so later commands return to it. Off for a browser that is never re-attached. */
  rememberTab?: boolean;
  /** Session ID used to scope remembered tab files (`tabPathFor(sessionId)`) without relying on global `currentId`. */
  sessionId?: string;
  /** Note the pages that ask for a new window. For an engine that opens none (Lightpanda, Obscura), so the log shows it. */
  trackWindows?: boolean;
  /** The browser reads this machine's files: uploads are given to it as paths instead of as contents. */
  sameHost?: boolean;
  /** With port or endpoint: a browser that has no tab yet (a command just started) is given one. */
  newTabIfNone?: boolean;
  /** With port or endpoint: record the connection's requests into this HAR file, until close. */
  har?: string | null;
  /** Leave scripts, styles, images and fonts out of the HAR, where whatever reads it skips them. */
  harSkipStatic?: boolean;
  /** Where files the page downloads are saved. Absolute; made if missing. Needs downloadStaging for a remote one. */
  downloadDir?: string | null;
  /** With downloadDir and an endpoint: the browser cannot write there, so it saves here first. */
  downloadStaging?: DownloadStaging | null;
  /** Service boundary: refuse document navigations, redirects, and new tabs outside these hosts. */
  allowedDomains?: string[] | null;
  /** Fill in what the engine lacks (Obscura: iterable select.selectedOptions) so snapshot reads the page as in Chrome. */
  compat?: boolean;
  /** Override page viewport metrics (applied before initial navigation). */
  viewport?: Viewport | null;
}
