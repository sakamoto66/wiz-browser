/** Leaving a field on a page that puts a typed value back, in a real Chrome. */

import { pathToFileURL } from "node:url";
import { afterEach, expect, test } from "vitest";
import { LEAVE_FIELD } from "../../src/agent/flow/leave.ts";
import { Browser } from "../../src/browser/index.ts";

let browser: Browser | null = null;
afterEach(async () => {
  await browser?.close();
  browser = null;
});

const type = `(() => { const field = document.getElementById("qty"); field.focus(); field.value = "3"; })()`;

test("tells a field that puts its value back when left, and leaves a suggestion field alone", async () => {
  browser = await Browser.open(pathToFileURL("tasks/fixtures/qty_stepper.html").href, {});
  await browser.evaluate(type);
  expect(await browser.evaluate(LEAVE_FIELD)).toEqual({ label: "Quantity", typed: "3", shown: "1" });

  await browser.evaluate(`document.getElementById("qty").setAttribute("aria-autocomplete", "list")`);
  await browser.evaluate(type);
  expect(await browser.evaluate(LEAVE_FIELD)).toBeNull();
  expect(await browser.evaluate("document.activeElement.id")).toBe("qty");
});
