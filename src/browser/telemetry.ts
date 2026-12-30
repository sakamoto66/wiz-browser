/** Always-on bounded console and network telemetry ring buffers for local Chromium sessions. */

import type { BrowserContext, Page as PlaywrightPage } from "playwright-core";

export interface ConsoleEntry {
  level: string;
  text: string;
  ts: number;
}

export interface NetworkEntry {
  method: string;
  url: string;
  status: number | null;
  error?: string;
  ts: number;
}

const MAX_LOG_ENTRIES = 300;

function pushRing<T>(buf: T[], entry: T): void {
  if (buf.length >= MAX_LOG_ENTRIES) buf.shift();
  buf.push(entry);
}

export class TelemetryTracker {
  private readonly consoleLog: ConsoleEntry[] = [];
  private readonly networkLog: NetworkEntry[] = [];
  private readonly watchedPages = new WeakSet<PlaywrightPage>();
  private dialogs: string[] = [];

  watch(context: BrowserContext): void {
    const attachPage = (p: PlaywrightPage) => {
      if (this.watchedPages.has(p)) return;
      this.watchedPages.add(p);
      p.on("console", (msg) => {
        pushRing(this.consoleLog, { level: msg.type(), text: msg.text().slice(0, 300), ts: Date.now() });
      });
      p.on("pageerror", (err) => {
        pushRing(this.consoleLog, {
          level: "pageerror",
          text: String(err?.message ?? err).slice(0, 300),
          ts: Date.now(),
        });
      });
      p.on("dialog", (dialog) => {
        const text = `${dialog.type()}: ${dialog.message()}`.slice(0, 300);
        pushRing(this.consoleLog, { level: "dialog", text, ts: Date.now() });
        pushRing(this.dialogs, text);
        void dialog.dismiss().catch(() => {});
      });
      p.on("response", (res) => {
        pushRing(this.networkLog, {
          method: res.request().method(),
          url: res.url().slice(0, 300),
          status: res.status(),
          ts: Date.now(),
        });
      });
      p.on("requestfailed", (req) => {
        pushRing(this.networkLog, {
          method: req.method(),
          url: req.url().slice(0, 300),
          status: null,
          error: req.failure()?.errorText ?? "failed",
          ts: Date.now(),
        });
      });
    };
    for (const p of context.pages()) attachPage(p);
    context.on("page", attachPage);
  }

  /** Native dialogs dismissed since the last call. */
  takeDialogs(): string[] {
    return this.dialogs.splice(0);
  }

  consoleMessages(filter?: string, sinceTs?: number): ConsoleEntry[] {
    const base = sinceTs !== undefined ? this.consoleLog.filter((e) => e.ts >= sinceTs) : [...this.consoleLog];
    if (!filter) return base;
    const needle = filter.toLowerCase();
    return base.filter((e) => e.level.toLowerCase().includes(needle) || e.text.toLowerCase().includes(needle));
  }

  networkRequests(filter?: string, sinceTs?: number): NetworkEntry[] {
    const base = sinceTs !== undefined ? this.networkLog.filter((e) => e.ts >= sinceTs) : [...this.networkLog];
    if (!filter) return base;
    const needle = filter.toLowerCase();
    return base.filter(
      (e) =>
        e.url.toLowerCase().includes(needle) ||
        e.method.toLowerCase().includes(needle) ||
        String(e.status ?? "").includes(needle) ||
        (e.error?.toLowerCase().includes(needle) ?? false),
    );
  }
}
