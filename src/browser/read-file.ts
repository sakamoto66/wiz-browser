/** Reads a file on the browser's machine over CDP, for a browser whose disk this side cannot see. */

import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import type { CDPSession, Page as PlaywrightPage } from "playwright-core";
import { sleep } from "../core/format.ts";

const MAX_BYTES = 100 * 1024 * 1024;
const CHUNK = 1024 * 1024;
const ATTEMPTS = 3;

/** Runs on the file input: its file's size, and one part of it as base64. */
const SIZE = "function () { return this.files[0]?.size ?? 0; }";
const PART = `function (at, length) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(this.files[0].slice(at, at + length));
  });
}`;

/**
 * The file is given to a file input made in an isolated world of the page and never added to the document, so the
 * page's scripts cannot see it. A navigation destroys that world: reading changes nothing, so it starts over.
 * A browser takes a missing path for an empty file, so the size has to be the one the download reported.
 */
export async function readBrowserFile(
  page: () => PlaywrightPage,
  path: string,
  target: string,
  bytes: number,
): Promise<void> {
  if (bytes > MAX_BYTES) throw new Error(`larger than ${MAX_BYTES / CHUNK} MiB`);
  for (let attempt = 1; ; attempt++) {
    let cdp: CDPSession | null = null;
    try {
      const current = page();
      cdp = await current.context().newCDPSession(current);
      await readOnce(cdp, path, target, bytes);
      return;
    } catch (error) {
      rmSync(target, { force: true });
      if (attempt >= ATTEMPTS) throw error;
      await sleep(500);
    } finally {
      await cdp?.detach().catch(() => {});
    }
  }
}

async function readOnce(cdp: CDPSession, path: string, target: string, bytes: number): Promise<void> {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const world = await cdp.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id });
  const { result } = await cdp.send("Runtime.evaluate", {
    contextId: world.executionContextId,
    expression: "Object.assign(document.createElement('input'), { type: 'file' })",
  });
  const objectId = result.objectId as string;
  await cdp.send("DOM.setFileInputFiles", { objectId, files: [path] });
  const call = async (functionDeclaration: string, ...args: number[]): Promise<unknown> => {
    const answer = await cdp.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
      awaitPromise: true,
    });
    if (answer.exceptionDetails) throw new Error("the browser could not read the downloaded file");
    return answer.result.value;
  };
  const size = await call(SIZE);
  if (size !== bytes) throw new Error(`read ${size} of ${bytes} bytes`);
  writeFileSync(target, "");
  for (let at = 0; at < bytes; at += CHUNK) {
    appendFileSync(target, Buffer.from((await call(PART, at, CHUNK)) as string, "base64"));
  }
}
