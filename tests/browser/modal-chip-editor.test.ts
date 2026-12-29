/** Real headless Chrome tests for modal scoping, token-chip remove controls, autocomplete blur guard, code-editor canvases, and sr-only text. */

import { afterEach, expect, test } from "vitest";
import { blurVerifyAfterFill } from "../../src/agent/blur-verify.ts";
import { buildAllUsableCandidates } from "../../src/agent/facts/candidates.ts";
import { Browser } from "../../src/browser/index.ts";
import type { Action } from "../../src/core/types.ts";
import { render } from "../../src/output.ts";
import { compactElements } from "../../src/service/observe-format.ts";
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

test("Open <label> click actions are emitted only for picker/combobox fields, Magento sr-only patterns are filtered, and Monaco fill waits for async editor focus", async () => {
  const url = fixture(
    "open_click_sr_monaco.html",
    `<!doctype html><style>
      .fz0 { font-size: 0; line-height: 0; }
      .indent-hide { text-indent: -9999px; overflow: hidden; display: inline-block; width: 10px; }
      .clip1 { overflow: hidden; position: absolute; width: 1px; height: 20px; }
    </style><body>
      <label>Product Name <input id="plain-name" type="text"></label>
      <label>Notes <textarea id="plain-notes"></textarea></label>
      <label>Assignee <input id="combo" type="text" role="combobox" aria-haspopup="listbox"></label>
      <div class="datepicker"><label>Due Date <input id="due" type="text"></label></div>
      <button id="seo">
        <span>Search Engine Optimization</span>
        <span class="fz0">Changes have been made to this section that have not been saved.</span>
        <span class="indent-hide">Hidden tooltip text</span>
        <span class="clip1">Clipped helper notice</span>
      </button>
      <div class="monaco-editor" style="width:400px;height:140px;position:relative">
        <div class="view-lines" style="width:360px;height:120px"
          onmousedown="setTimeout(() => document.getElementById('monaco-ta').focus(), 90)">const initial = 1;</div>
        <textarea id="monaco-ta" aria-label="File editor" style="opacity:0;width:1px;height:1px"></textarea>
      </div>
    </body>`,
  );
  browser = await Browser.open(url);
  const page = await browser.observe();
  const actions = page.actions as Action[];
  const labels = actions.map((a) => a.label);

  // Plain inputs/textareas have no duplicate "Open <label>" click action; combobox & datepicker inputs keep theirs.
  expect(labels).toContain("Product Name");
  expect(labels).not.toContain("Open Product Name");
  expect(labels).toContain("Notes");
  expect(labels).not.toContain("Open Notes");
  expect(labels).toContain("Open Assignee");
  expect(labels).toContain("Open Due Date");

  // Magento-style visually hidden spans do not pollute button label or page text.
  expect(labels).toContain("Search Engine Optimization");
  expect(labels.some((l) => String(l).includes("Changes have been made"))).toBe(false);
  expect(String(page.text ?? "")).not.toContain("Hidden tooltip text");
  expect(String(page.text ?? "")).not.toContain("Clipped helper notice");

  // Monaco surface text is exposed as action.value and fill waits for async surface->textarea focus (>50ms).
  const editorFill = actions.find((a) => a.kind === "fill" && a.label === "File editor");
  expect(editorFill?.code_editor).toBe(true);
  expect(editorFill?.value).toBe("const initial = 1;");
  await browser.act(editorFill as Action, page, "const updated = 2;");
  expect(await browser.evaluate("document.getElementById('monaco-ta').value")).toBe("const updated = 2;");
});

test("zero-size opacity-1 Monaco textarea is exposed via view-lines and Scott-Kellum / offscreen sr-only spans are excluded", async () => {
  const url = fixture(
    "zero_monaco_and_kellum_sr.html",
    `<!doctype html><style>
      .kellum { display: inline-block; width: 20px; overflow: hidden; white-space: nowrap; text-indent: 100%; }
      .offscreen-sr { position: absolute; left: -9999px; top: 0; }
    </style><body>
      <button id="content-btn">
        <span>Content</span>
        <span class="kellum">Changes have been made to this section that have not been saved.</span>
        <span class="offscreen-sr">Offscreen screen reader notice</span>
      </button>
      <div class="monaco-editor" style="width:420px;height:160px;position:relative">
        <div class="view-lines" style="width:400px;height:140px"
          onmousedown="event.preventDefault(); document.getElementById('zero-ta').focus()">&lt;title&gt;old&lt;/title&gt;</div>
        <textarea id="zero-ta" aria-label="Editor content" aria-autocomplete="both" style="opacity:1;position:absolute;top:0;left:0;width:0;height:0;border:0;padding:0"></textarea>
      </div>
    </body>`,
  );
  browser = await Browser.open(url);
  const page = await browser.observe();
  const actions = page.actions as Action[];
  const labels = actions.map((a) => a.label);

  expect(labels).toContain("Content");
  expect(labels).not.toContain("Open Editor content");
  expect(labels.some((l) => String(l).includes("Changes have been made"))).toBe(false);
  expect(String(page.text ?? "")).not.toContain("Changes have been made");
  expect(String(page.text ?? "")).not.toContain("Offscreen screen reader notice");

  const editorFill = actions.find((a) => a.kind === "fill" && a.label === "Editor content");
  expect(editorFill?.code_editor).toBe(true);
  expect(editorFill?.offscreen).toBeUndefined();
  expect(editorFill?.value).toBe("<title>old</title>");
  expect(buildAllUsableCandidates(actions, "Edit title").find((c) => c.raw.code_editor)?.summary).toContain(
    "CODE_EDITOR_REPLACES_ALL",
  );
  expect(compactElements(page).items.some((line) => line.includes("code_editor=replaces_all"))).toBe(true);
  expect(render(page)).toContain("code_editor=replaces_all");
  await browser.act(editorFill as Action, page, "<title>GIVE ME SPACE</title>");
  expect(await browser.evaluate("document.getElementById('zero-ta').value")).toBe("<title>GIVE ME SPACE</title>");
});
