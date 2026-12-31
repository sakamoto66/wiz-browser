/** Download capture for sessions with `download_dir`. */

import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { Browser, BrowserContext, Page as PlaywrightPage } from "playwright-core";
import { sleep } from "../core/format.ts";
import type { Downloaded } from "../core/types.ts";
import { readBrowserFile } from "./read-file.ts";

const DOWNLOAD_START_MS = 1500;
const DOWNLOAD_DONE_MS = 60_000;

/** A folder on the browser's side, for a browser that cannot write into the download directory. */
export interface DownloadStaging {
  /** As the browser writes it. */
  there: string;
  /** As this side reads it (Windows Chrome from WSL). Without it, files are read back over CDP (a remote browser). */
  here?: string;
}

/** A file in a folder of the browser's machine, which need not use this side's separator. */
function browserPath(folder: string, name: string): string {
  const separator = folder.includes("\\") ? "\\" : "/";
  return `${folder.replace(/[\\/]+$/, "")}${separator}${name}`;
}

/** Whether a page of the context has this frame. A frame of another site has a session and a frame tree of its own. */
async function hasFrame(context: BrowserContext, frameId: string): Promise<boolean> {
  type Tree = { frame: { id: string }; childFrames?: Tree[] };
  const within = (tree: Tree): boolean => tree.frame.id === frameId || (tree.childFrames ?? []).some(within);
  for (const part of context.pages().flatMap((page) => [page, ...page.frames().slice(1)])) {
    const session = await context.newCDPSession(part).catch(() => null); // None for a frame of the page's own site.
    const tree = await session?.send("Page.getFrameTree").catch(() => null);
    await session?.detach().catch(() => {});
    if (tree && within(tree.frameTree)) return true;
  }
  return false;
}

export class DownloadTracker {
  private readonly dir: string | null;
  private downloaded: Downloaded[] = [];
  private readonly saving: Promise<unknown>[] = [];
  /** Those that began before the action running now. */
  private readonly earlier: Promise<unknown>[] = [];
  /** Names being written: the file is not there until its download ends. */
  private readonly claimed = new Set<string>();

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
        const suggested = download.suggestedFilename();
        const save = this.save(suggested, (target) => download.saveAs(target));
        this.saving.push(save.catch((error) => this.failed(suggested, error)));
      });
    };
    for (const page of context.pages()) watch(page);
    context.on("page", watch);
  }

  /**
   * Has the browser save into the staging folder, and brings each finished file from there into the download directory.
   * It replaces the folder Playwright gave the browser on connecting, so it comes after that. `page` is the page to read
   * a remote file through; `browserContextId` is needed for a context other than the default one.
   */
  async stage(browser: Browser, page: () => PlaywrightPage, browserContextId?: string): Promise<void> {
    const { dir, staging } = this;
    if (!dir || !staging) return;
    if (staging.here) mkdirSync(staging.here, { recursive: true });
    const session = await browser.newBrowserCDPSession();
    const running = new Map<string, (end: { state: string; receivedBytes: number }) => void>();
    let queue: Promise<unknown> = Promise.resolve(); // One at a time: two files of one name must not take one place.
    // The browser reports the downloads of every context, so a shared one also those of other sessions. The targets are
    // remembered: a tab opened only for a download is gone at once.
    const contexts = new Map<string, string | undefined>();
    let shared = Boolean(browserContextId);
    if (shared) {
      session.on("Target.targetCreated", ({ targetInfo }) => {
        contexts.set(targetInfo.targetId, targetInfo.browserContextId);
      });
      // A browser that cannot tell its targets cannot tell whose a download is either: every one is taken.
      shared = await session.send("Target.setDiscoverTargets", { discover: true }).then(
        () => true,
        () => false,
      );
    }
    const isOurs = async (frameId: string) =>
      !shared ||
      (contexts.has(frameId)
        ? contexts.get(frameId) === browserContextId
        : await hasFrame(page().context(), frameId).catch(() => false));
    session.on("Browser.downloadWillBegin", async ({ frameId, guid, suggestedFilename }) => {
      const ended = new Promise<{ state: string; receivedBytes: number }>((done) => running.set(guid, done));
      if (!(await isOurs(frameId))) return void running.delete(guid);
      const save = Promise.all([ended, queue]).then(([end]) => this.fetch(staging, guid, suggestedFilename, end, page));
      queue = save.catch(() => null);
      this.saving.push(queue);
    });
    session.on("Browser.downloadProgress", ({ guid, state, receivedBytes }) => {
      if (state !== "inProgress") running.get(guid)?.({ state, receivedBytes });
    });
    await session.send("Browser.setDownloadBehavior", {
      behavior: "allowAndName",
      downloadPath: staging.there,
      eventsEnabled: true,
      ...(browserContextId ? { browserContextId } : {}),
    });
  }

  private async fetch(
    staging: DownloadStaging,
    guid: string,
    suggested: string,
    end: { state: string; receivedBytes: number },
    page: () => PlaywrightPage,
  ): Promise<void> {
    const source = staging.here ? join(staging.here, guid) : null;
    try {
      if (end.state !== "completed") throw new Error("the browser canceled it");
      await this.save(suggested, (target) =>
        source
          ? copyFileSync(source, target)
          : readBrowserFile(page, browserPath(staging.there, guid), target, end.receivedBytes),
      );
    } catch (error) {
      this.failed(suggested, error);
    } finally {
      if (source) rmSync(source, { force: true }); // A saved profile outlives the session.
    }
  }

  private failed(suggested: string, error: unknown): void {
    const reason = error instanceof Error ? (error.message.split("\n")[0] as string) : String(error);
    this.downloaded.push({ name: basename(suggested) || "download", bytes: 0, error: reason });
  }

  private async save(suggested: string, write: (target: string) => void | Promise<void>): Promise<void> {
    const dir = this.dir as string;
    const wanted = basename(suggested) || "download";
    const dot = wanted.lastIndexOf(".");
    const [stem, extension] = dot > 0 ? [wanted.slice(0, dot), wanted.slice(dot)] : [wanted, ""];
    let name = wanted;
    // Never over an existing file, or one still being written: a repeated name gets " (1)".
    const taken = () => this.claimed.has(name) || existsSync(join(dir, name));
    for (let n = 1; taken(); n++) name = `${stem} (${n})${extension}`;
    this.claimed.add(name);
    try {
      await write(join(dir, name));
    } finally {
      this.claimed.delete(name);
    }
    this.downloaded.push({ name, bytes: statSync(join(dir, name)).size });
  }

  /** The files the last act downloaded, once. */
  take(): Downloaded[] {
    const found = this.downloaded;
    this.downloaded = [];
    return found;
  }

  /** A download an earlier action started late is not the one `collect` waits for. */
  beginAction(): void {
    this.earlier.push(...this.saving.splice(0));
  }

  /** After an input that may start a download: waits for one to begin, then for every one to be saved. */
  async collect(): Promise<void> {
    if (!this.dir) return;
    const started = Date.now();
    while (Date.now() - started < DOWNLOAD_START_MS && this.saving.length === 0) await sleep(100);
    const saving = [...this.earlier.splice(0), ...this.saving.splice(0)];
    if (!saving.length) return;
    await Promise.race([Promise.all(saving), sleep(DOWNLOAD_DONE_MS)]);
  }
}
