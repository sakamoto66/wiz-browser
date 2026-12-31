/** Regressions found while reviewing the second round of the fourth audit, on real Chrome. No models. */

import { chromium } from "playwright-core";
import { afterEach, beforeEach, expect, test } from "vitest";
import { Browser } from "../../src/browser/index.ts";
import { deps } from "../../src/commands/context.ts";
import { readEntireList } from "../../src/scans/auto-scan.ts";
import { closeAllPersistentSessions, enablePersistentMode, executePlaybook } from "../../src/service/index.ts";
import * as session from "../../src/storage/session.ts";
import { inDirectory, tmpPath } from "../helpers.ts";
import { isolate } from "../jev.ts";
import { fixture } from "./support.ts";

let cleanup: () => Promise<void>;
const { startChrome } = deps;
beforeEach(() => {
  ({ cleanup } = isolate());
});
afterEach(async () => {
  deps.startChrome = startChrome;
  await closeAllPersistentSessions();
  enablePersistentMode(false);
  await cleanup();
});

const LONG = "about this shop ".repeat(60);
const NAMES = ["Alpha teapot", "Beta teapot", "Gamma teapot", "Delta teapot"];
const items = (tag: string) =>
  NAMES.map((name) => `<${tag} class="entry"><h3>${name}</h3><p>made of clay</p></${tag}>`).join("");
const CALENDAR = `<table><tr><td>1</td><td>2</td></tr><tr><td>8</td><td>9</td></tr><tr><td>15</td><td>16</td></tr></table>`;

test.each([
  [
    "a long text in the other column",
    `<div class="col">${items("div")}</div><div class="col">${"<div>a</div>".repeat(5)}<div>${LONG}</div></div>`,
  ],
  ["an introduction beside the rows", `<div><div class="intro"><h2>Shop</h2>${LONG}</div>${items("div")}</div>`],
  ["a calendar", `${CALENDAR}<div>${items("article")}</div>`],
])(
  "%s does not change what is read of a list",
  async (_name, html) => {
    const browser = await Browser.open(`data:text/html,${encodeURIComponent(`<!doctype html><main>${html}</main>`)}`);
    try {
      const { list } = await readEntireList(browser);
      expect(list).toMatchObject({ count: 4, complete: true });
      expect(list?.items[0]).toContain("Alpha");
    } finally {
      await browser.close();
    }
  },
  60_000,
);

test("a search sent with Enter keeps the key when the form's button is hidden", async () => {
  enablePersistentMode(true);
  const url = fixture(
    "hidden.html",
    '<title>Search</title><form><label>Search <input name="q"></label><button style="display:none">Go</button></form>',
  );
  let port = 0;
  deps.startChrome = (async (options: Parameters<typeof session.startChrome>[0]) => {
    const state = await session.startChrome({ ...options, headed: false });
    port = state.port;
    return state;
  }) as typeof deps.startChrome;
  const saved = await inDirectory(tmpPath(), async () => {
    await executePlaybook({ action: "record_start", id: "a/hidden", url });
    const person = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const page = person.contexts()[0].pages()[0];
    await page.getByLabel("Search").click();
    await page.keyboard.type("lisbon");
    await page.keyboard.press("Enter");
    await page.waitForURL(/q=lisbon/);
    await person.close();
    return await executePlaybook({ action: "record_stop", id: "a/hidden" });
  });
  expect(saved.playbook?.steps).toEqual(['Fill "Search" with {search}', 'Press Enter on "Search"']);
});
