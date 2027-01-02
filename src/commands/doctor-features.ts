/**
 * The `upload files`, `download files` and `har` checks of `wiz-browser doctor --browser NAME`: a `local` browser is always
 * allowed these, so this has it try each, in a folder under the working directory, where uploads come from.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Driver } from "../browser/driver.ts";
import type { HarDocument } from "../browser/har.ts";

const CONTENT = "wiz-browser file check";
const SAVE = "wiz-browser save a file";
const WAIT_MS = 5000;

const pause = () => new Promise((resolve) => setTimeout(resolve, 100));

async function until(seen: () => Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + WAIT_MS;
  while (!(await seen())) {
    if (Date.now() > deadline) return false;
    await pause();
  }
  return true;
}

export async function checkUpload(driver: Driver, dir: string): Promise<string> {
  const path = join(dir, "upload.txt");
  writeFileSync(path, CONTENT);
  await driver.evaluate(
    `document.body.innerHTML = '<input type="file" aria-label="wiz-browser file" ' +
      'onchange="this.files[0].text().then((read) => { document.title = read })">'`,
  );
  const page = await driver.observe();
  const action = page.actions.find((candidate: { kind?: string }) => candidate.kind === "upload");
  if (!action) throw new Error("the page does not show its file input");
  await driver.act(action, page, path, driver.mintPressToken?.());
  if (!(await until(async () => (await driver.evaluate("document.title")) === CONTENT))) {
    throw new Error("the page could not read the uploaded file");
  }
  return "the page read an uploaded file";
}

/** The driver must have been opened to save downloads in `dir`. */
export async function checkDownload(driver: Driver, dir: string): Promise<string> {
  await driver.evaluate(
    `document.body.innerHTML = '<button>${SAVE}</button>';
    document.querySelector("button").onclick = () => {
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob(["${CONTENT}"]));
      link.download = "download.txt";
      link.click();
    }`,
  );
  const page = await driver.observe();
  const action = page.actions.find((candidate: { label?: string }) => candidate.label === SAVE);
  if (!action) throw new Error("the test page could not be operated");
  await driver.act(action, page, null, driver.mintPressToken?.());
  const saved = join(dir, "download.txt");
  if (!(await until(async () => existsSync(saved) && readFileSync(saved, "utf8") === CONTENT))) {
    throw new Error(`the file was not saved within ${WAIT_MS / 1000} seconds`);
  }
  await driver.takeDownloads?.();
  return "the downloaded file was saved";
}

/**
 * The driver must have been opened to record into `check.har` in `dir`. This ends that recording.
 * null: the browser cannot reach a test server on this machine, so nothing is learnt.
 */
export async function checkHar(driver: Driver, dir: string): Promise<string | null> {
  let received = false;
  const server = createServer((_request, response) => {
    received = true;
    response.writeHead(200, { "content-type": "text/html" }).end("<p>wiz-browser</p>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/har`;
  try {
    await driver.goto(url).catch(() => {});
    await until(async () => received);
    const written = await driver.stopHar?.();
    if (written?.error) throw new Error(written.error);
    if (!received) return null;
    const { log } = JSON.parse(readFileSync(join(dir, "check.har"), "utf8")) as HarDocument;
    if (!log.entries.some((entry) => entry.request.url === url)) throw new Error("the request is not in the HAR");
    return "recorded a request";
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
