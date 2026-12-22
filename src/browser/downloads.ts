/** Download capture for sessions with `download_dir`. */

import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { Browser, BrowserContext, Page as PlaywrightPage } from "playwright-core";
import { sleep } from "../core/format.ts";

const DOWNLOAD_START_MS = 1500;
const DOWNLOAD_DONE_MS = 60_000;

/** One folder under both of its names, for a browser whose paths differ from ours (Windows Chrome from WSL). */
export interface DownloadStaging {
  /** As this side reads it. */
  here: string;
  /** As the browser writes it. */
  there: string;
}

export class DownloadTracker {
  private readonly dir: string | null;
  private downloaded: { name: string; bytes: number }[] = [];
  private readonly saving: Promise<unknown>[] = [];

  private readonly staging: DownloadStaging | null;

  constructor(downloadDir: string | null, staging: DownloadStaging | null = null) {
    this.dir = downloadDir;
    this.staging = staging;
  }

  /** Saves what the pages download into the download directory. Playwright holds a download until it is saved. */
  allow(context: BrowserContext): void {
    if (!this.dir) return;
    mkdirSync(this.dir, { recursive: true });
    if (this.staging) return; // `stage` takes these: Playwright cannot save what it cannot reach.
    const watch = (page: PlaywrightPage) => {
      page.on("download", (download) => {
        const save = this.save(download.suggestedFilename(), (target) => download.saveAs(target));
        this.saving.push(save.catch(() => null));
      });
    };
    for (const page of context.pages()) watch(page);
    context.on("page", watch);
  }

  /**
   * Has the browser save into the staging folder, and moves each finished file from there into the download directory.
   * It replaces the folder Playwright gave the browser on connecting, so it comes after that.
   */
  async stage(browser: Browser): Promise<void> {
    const { dir, staging } = this;
    if (!dir || !staging) return;
    mkdirSync(staging.here, { recursive: true });
    const session = await browser.newBrowserCDPSession();
    const running = new Map<string, (completed: boolean) => void>();
    session.on("Browser.downloadWillBegin", ({ guid, suggestedFilename }) => {
      const source = join(staging.here, guid);
      const save = new Promise<boolean>((done) => running.set(guid, done)).then(async (completed) => {
        if (completed) await this.save(suggestedFilename, (target) => copyFileSync(source, target));
        rmSync(source, { force: true }); // A saved profile outlives the session.
      });
      this.saving.push(save.catch(() => null));
    });
    session.on("Browser.downloadProgress", ({ guid, state }) => {
      if (state !== "inProgress") running.get(guid)?.(state === "completed");
    });
    await session.send("Browser.setDownloadBehavior", {
      behavior: "allowAndName",
      downloadPath: staging.there,
      eventsEnabled: true,
    });
  }

  private async save(suggested: string, write: (target: string) => void | Promise<void>): Promise<void> {
    const dir = this.dir as string;
    const wanted = basename(suggested) || "download";
    const dot = wanted.lastIndexOf(".");
    const [stem, extension] = dot > 0 ? [wanted.slice(0, dot), wanted.slice(dot)] : [wanted, ""];
    let name = wanted;
    // Never over an existing file: a repeated name gets " (1)".
    for (let n = 1; existsSync(join(dir, name)); n++) name = `${stem} (${n})${extension}`;
    await write(join(dir, name));
    this.downloaded.push({ name, bytes: statSync(join(dir, name)).size });
  }

  /** The files the last act downloaded, once. */
  take(): { name: string; bytes: number }[] {
    const found = this.downloaded;
    this.downloaded = [];
    return found;
  }

  /** After an input that may start a download: waits for one to begin, then for every one to be saved. */
  async collect(): Promise<void> {
    if (!this.dir) return;
    const started = Date.now();
    while (Date.now() - started < DOWNLOAD_START_MS && this.saving.length === 0) await sleep(100);
    const saving = this.saving.splice(0);
    if (!saving.length) return;
    await Promise.race([Promise.all(saving), sleep(DOWNLOAD_DONE_MS)]);
  }
}
