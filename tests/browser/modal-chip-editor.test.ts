/** Real headless Chrome tests for modal scoping, token-chip remove controls, autocomplete blur guard, code-editor canvases, and sr-only text. */

import { afterEach, expect, test } from "vitest";
import { blurVerifyAfterFill } from "../../src/agent/blur-verify.ts";
import { Browser } from "../../src/browser/index.ts";
import type { Action } from "../../src/core/types.ts";
import { fixture } from "./support.ts";

let browser: Browser | null = null;

afterEach(async () => {
  await browser?.close();
  browser = null;
});

test("open modal dialog with interactive controls scopes actions to the modal and excludes occluded background controls", async () => {
  const url = fixture(
    "modal_scoping.html",
    `<!doctype html><body>
      <main>
        <button id="bg-btn">Background Save</button>
        <a href="#far" style="display:block;margin-top:1600px">Offscreen Link</a>
      </main>
      <div role="dialog" aria-modal="true" aria-label="Invite members"
           style="position:fixed;inset:0;background:rgba(0,0,0,0.4);display:flex;align-items:center;justify-content:center">
        <div style="background:#fff;padding:24px;width:400px">
          <h2>Invite members</h2>
          <input type="text" aria-label="Username or email address">
          <button id="invite-btn">Invite</button>
          <button aria-label="Close">×</button>
        </div>
      </div>
    </body>`,
  );
  browser = await Browser.open(url);
  const page = await browser.observe();
  const labels = (page.actions as Action[]).map((a) => a.label);
  expect(labels).toContain("Invite");
  expect(labels).toContain("Username or email address");
  expect(labels).toContain("Close");
  expect(labels).not.toContain("Background Save");
  expect(labels).not.toContain("Offscreen Link");
});

test("selected token-chip close controls are labeled as Remove selected with token_remove=true and autocomplete inputs do not blur", async () => {
  const url = fixture(
    "token_chip_autocomplete.html",
    `<!doctype html><body>
      <div class="gl-token-selector">
        <span class="gl-token" tabindex="0">
          <img alt="avatar" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" width="16" height="16">
          <span>yjlou</span>
          <span class="gl-token-close" aria-label="Close">×</span>
        </span>
        <span class="gl-token">
          <span>alice</span>
          <button type="button" class="gl-token-close" aria-label="Close">×</button>
        </span>
        <input id="member-input" type="text" aria-label="Username or email address">
        <ul role="listbox" style="display:block;list-style:none;padding:0;margin:0">
          <li role="option">bob</li>
        </ul>
      </div>
    </body>`,
  );
  browser = await Browser.open(url);
  const page = await browser.observe();
  const actions = page.actions as Action[];
  const yjlouChip = actions.find((a) => a.label === "Remove selected: yjlou");
  const aliceChip = actions.find((a) => a.label === "Remove selected: alice");
  expect(yjlouChip?.token_remove).toBe(true);
  expect(aliceChip?.token_remove).toBe(true);
  expect(actions.some((a) => /avatar/i.test(String(a.label ?? "")))).toBe(false);

  const input = actions.find((a) => a.kind === "fill" && a.label === "Username or email address");
  expect(input).toBeDefined();
  await browser.act(input as Action, page, "bob");
  const blur = await blurVerifyAfterFill(browser, input as Action, "bob", 1);
  expect(blur.reverted).toBe(false);
  expect(await browser.evaluate("document.activeElement?.id")).toBe("member-input");
});

test("code-editor textarea sets code_editor=true, skips blur-revert, and excludes editor canvases from unseen.canvases", async () => {
  const url = fixture(
    "monaco_editor.html",
    `<!doctype html><body>
      <div class="monaco-editor" style="width:400px;height:200px;position:relative">
        <div class="view-lines" style="width:360px;height:180px">const x = 1;</div>
        <canvas width="100" height="100" style="width:40px;height:180px"></canvas>
        <textarea aria-label="Editor content" style="opacity:0;width:1px;height:1px"></textarea>
      </div>
    </body>`,
  );
  browser = await Browser.open(url);
  const page = await browser.observe();
  expect(page.status?.unseen?.canvases).toBe(0);
  const editorFill = (page.actions as Action[]).find((a) => a.kind === "fill" && a.label === "Editor content");
  expect(editorFill?.code_editor).toBe(true);

  const blur = await blurVerifyAfterFill(browser, editorFill as Action, "full multi-line file\nline 2", 1);
  expect(blur.reverted).toBe(false);
});

test("visually-hidden helper spans (clip: rect(0,0,0,0)) do not pollute button labels, click targets, or page text, while icon-only sr-only labels remain", async () => {
  const url = fixture(
    "sr_only.html",
    `<!doctype html><style>
      .abs-visually-hidden, .sr-only {
        border: 0;
        clip: rect(0, 0, 0, 0);
        height: 1px;
        margin: -1px;
        overflow: hidden;
        padding: 0;
        position: absolute;
        width: 1px;
      }
    </style><body>
      <button id="cfg">
        <span>Configurations</span>
        <span class="abs-visually-hidden">Changes have been made to this section that have not been saved.</span>
      </button>
      <button id="icon-only">
        <span aria-hidden="true">×</span>
        <span class="sr-only">Close panel</span>
      </button>
      <span class="abs-visually-hidden" tabindex="0">Hidden status note</span>
    </body>`,
  );
  browser = await Browser.open(url);
  const page = await browser.observe();
  const labels = (page.actions as Action[]).map((a) => a.label);
  expect(labels).toContain("Configurations");
  expect(labels).toContain("Close panel");
  expect(labels).not.toContain("Hidden status note");
  expect(labels.some((l) => String(l).includes("Changes have been made"))).toBe(false);
  expect(String(page.text ?? "")).not.toContain("Changes have been made");
  expect(String(page.text ?? "")).not.toContain("Hidden status note");
});
