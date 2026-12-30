import type { Actor } from "../agent/outcomes.ts";
import type { Downloaded } from "../core/types.ts";
import type { StorageState } from "../storage/auth.ts";
import type { PageCheck, PointInfo, ViewChoice } from "./index.ts";
import type { ConsoleEntry, NetworkEntry } from "./telemetry.ts";

/** What a command needs of a browser. Browser is the one implementation; tests stand in their own. */
export interface Driver extends Actor {
  view: ViewChoice | null;
  readonly version: string;
  contexts(nodes: number[]): Promise<Record<string, string>>;
  rows(knownSigs?: string[]): Promise<string[]>;
  mainListSigs?(): Promise<string[]>;
  screenshot(): Promise<Buffer>;
  screenshotJpeg?(quality?: number): Promise<string>;
  inspectPoint?(x: number, y: number): Promise<PointInfo | null>;
  check(): Promise<PageCheck>;
  /** Read-only evaluation in the page. */
  evaluate(expression: string, options?: { awaitPromise?: boolean }): Promise<unknown>;
  unseen(): Promise<Record<string, number>>;
  ignoredWindows(): Promise<string[]>;
  sentRequest(): Promise<boolean>;
  storageState(): Promise<StorageState>;
  restore(state: StorageState, url: string): Promise<string[]>;
  /** A further tab, which becomes the one observed and acted on. */
  openTab(url?: string): Promise<void>;
  listTabs(): Promise<{ index: number; active: boolean; url: string; title: string }[]>;
  /** False when only one tab is open or there is no tab of that number. */
  closeTab(index?: number): Promise<boolean>;
  goto(url: string): Promise<void>;
  /** Writes the session's HAR. null: none is recorded. */
  stopHar?(): Promise<{ entries: number; error?: string } | null>;
  /** Files the last act downloaded, once. */
  takeDownloads?(): Downloaded[] | Promise<Downloaded[]>;
  /** Native dialogs (alert, confirm, prompt) dismissed since the last call. */
  takeDialogs?(): string[];
  /** Console messages/errors recorded by the browser (local Chromium only). */
  getConsoleMessages?(filter?: string, sinceTs?: number): ConsoleEntry[];
  /** Network requests/responses recorded by the browser (local Chromium only). */
  getNetworkRequests?(filter?: string, sinceTs?: number): NetworkEntry[];
  /** Refuses document requests outside these hosts, for as long as it is connected. */
  guardDocuments(allow: string[]): Promise<void>;
  close(): Promise<void>;
}
