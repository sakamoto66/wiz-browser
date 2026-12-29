/** Real headless Chrome on the local fixtures. No model calls. */

import { afterEach, beforeEach, expect, test } from "vitest";
import { Browser, type ViewChoice } from "../../src/browser/index.ts";
import { render } from "../../src/output.ts";
import { actionSpace } from "../../src/policies/base.ts";
import { compactElements } from "../../src/service/runtime.ts";
import { ROOT } from "../helpers.ts";
import { find, fixture, task } from "./support.ts";

let browser: Browser;

async function open(url: string, view: ViewChoice | null = null) {
  browser = await Browser.open(url, { view });
  return browser;
}

beforeEach(async () => {
  await open(task.startUrl(ROOT));
});

afterEach(async () => {
  await browser.close();
});

test("a long select dropdown does not evict the form fields and button after it", async () => {
  const url = fixture(
    "long_select.html",
    `<!doctype html><body><main><form>
      <label>Street <input id="street" value="123 Main"></label>
      <label>Country <select id="country"></select></label>
      <label>State <select id="state"></select></label>
      <label>City <input id="city"></label>
      <button type="button" id="save" onclick="document.title='saved'">Save Order Address</button>
    </form></main>
    <div style="margin-top:1600px">
      <label>Offscreen Country <select id="off_country"></select></label>
      <button type="button" id="off_save">Offscreen Save</button>
    </div>
    <script>
      for (const id of ['country', 'off_country']) {
        const s = document.getElementById(id);
        for (let i = 1; i <= 260; i++) s.add(new Option('Country ' + i, 'C' + i));
      }
      const st = document.getElementById('state');
      for (let i = 1; i <= 50; i++) st.add(new Option('State ' + i, 'S' + i));
    </script></body>`,
  );
  await browser.close();
  const page = await (await open(url)).observe();
  const labels = page.actions.map((a: { label: string }) => a.label);
  expect(labels).toContain("City");
  expect(labels).toContain("Save Order Address");
  expect(labels).toContain("State → State 50");
  expect(labels).toContain("Country → Country 260");
  expect(labels).toContain("Offscreen Save");
  expect(page.omitted_actions).toBe(0);
});

test("unlabeled select and textarea do not concatenate their options or value into the accessible name", async () => {
  const url = fixture(
    "unlabeled_fields.html",
    `<!doctype html><body><form>
      <select id="region" title="State/Province">
        <option value="">Please select</option>
        <option value="AL">Alabama</option>
        <option value="NY">New York</option>
      </select>
      <select id="bare">
        <option value="1">One</option>
        <option value="2">Two</option>
      </select>
      <textarea id="notes" placeholder="Order notes">Existing long comment text</textarea>
    </form></body>`,
  );
  await browser.close();
  const page = await (await open(url)).observe();
  const labels = page.actions.map((a: { label: string }) => a.label);
  expect(labels).toContain("State/Province → New York");
  expect(labels).toContain("combobox → Two");
  expect(labels).toContain("Order notes");
  expect(labels.some((l: string) => l.includes("Alabama") && l.includes("New York"))).toBe(false);
  expect(labels.some((l: string) => l.includes("Existing long comment text"))).toBe(false);
});

test("a control covered by its own label or inner span can be clicked, while an unrelated label still blocks", async () => {
  const url = fixture(
    "label_toggle.html",
    `<!doctype html><body>
      <div style="position:relative;width:80px;height:32px">
        <input id="active" type="checkbox" style="width:80px;height:32px;margin:0">
        <label for="active" style="position:absolute;inset:0;display:block;background:#ccc">
          <span style="display:block;width:100%;height:100%">Active</span>
        </label>
      </div>
      <input id="other" type="checkbox">
      <div style="position:relative;width:80px;height:32px;margin-top:20px">
        <input id="blocked" type="checkbox" aria-label="Blocked" style="width:80px;height:32px;margin:0">
        <label for="other" style="position:absolute;inset:0;display:block;background:#fcc">Wrong</label>
      </div>
    </body>`,
  );
  await browser.close();
  const instance = await open(url);
  const page = await instance.observe();
  await instance.act(
    find(page, (a) => a.label === "Active"),
    page,
  );
  expect(await instance.evaluate("document.getElementById('active').checked")).toBe(true);
  const next = await instance.observe();
  await expect(
    instance.act(
      find(next, (a) => a.label === "Blocked"),
      next,
    ),
  ).rejects.toMatchObject({ changed: ["target_covered"] });
});

test("a multi-select can add and deselect options without clearing existing selections", async () => {
  const url = fixture(
    "multi_select.html",
    `<!doctype html><body><form>
      <label>Customer Groups
        <select id="groups" multiple size="4">
          <option value="0" selected>NOT LOGGED IN</option>
          <option value="1">General</option>
          <option value="2">Wholesale</option>
          <option value="3">Retailer</option>
        </select>
      </label>
    </form></body>`,
  );
  await browser.close();
  const instance = await open(url);
  let page = await instance.observe();
  await instance.act(
    find(page, (a) => a.label === "Customer Groups → General"),
    page,
  );
  expect(await instance.fresh(page)).toBe(false);
  expect(await instance.evaluate("[...document.getElementById('groups').selectedOptions].map(o => o.value)")).toEqual([
    "0",
    "1",
  ]);
  page = await instance.observe();
  await instance.act(
    find(page, (a) => a.label === "Customer Groups → Wholesale"),
    page,
  );
  page = await instance.observe();
  await instance.act(
    find(page, (a) => a.label === "Customer Groups → deselect NOT LOGGED IN"),
    page,
  );
  expect(await instance.evaluate("[...document.getElementById('groups').selectedOptions].map(o => o.value)")).toEqual([
    "1",
    "2",
  ]);
});

test("a stacked star-rating radio input covered by earlier labels is clicked via its own label", async () => {
  const url = fixture(
    "star_rating.html",
    `<!doctype html><style>
      .stars { position: relative; height: 28px; width: 150px; }
      .stars input { position: absolute; left: 0; top: 0; width: 16px; height: 16px; margin: 0; }
      .stars label { position: absolute; left: 0; top: 0; height: 28px; display: block; }
      .stars .r1 { width: 28px; z-index: 6; }
      .stars .r2 { width: 56px; z-index: 5; }
      .stars .r3 { width: 84px; z-index: 4; }
      .stars .r4 { width: 112px; z-index: 3; }
      .stars .r5 { width: 140px; z-index: 2; }
    </style><body><div class="stars">
      <input type="radio" name="rating" id="r1" value="1"><label class="r1" for="r1"><span>1 star</span></label>
      <input type="radio" name="rating" id="r2" value="2"><label class="r2" for="r2"><span>2 stars</span></label>
      <input type="radio" name="rating" id="r3" value="3"><label class="r3" for="r3"><span>3 stars</span></label>
      <input type="radio" name="rating" id="r4" value="4"><label class="r4" for="r4"><span>4 stars</span></label>
      <input type="radio" name="rating" id="r5" value="5"><label class="r5" for="r5"><span>5 stars</span></label>
    </div></body>`,
  );
  await browser.close();
  const instance = await open(url);
  for (const [label, id] of [
    ["5 stars", "r5"],
    ["3 stars", "r3"],
    ["1 star", "r1"],
  ] as const) {
    const page = await instance.observe();
    await instance.act(
      find(page, (a) => a.label === label),
      page,
    );
    expect(await instance.evaluate(`document.getElementById('${id}').checked`)).toBe(true);
  }
});

test("opacity:0 and display:none custom checkboxes/radios are observed and clicked via their visible labels", async () => {
  const url = fixture(
    "custom_toggles.html",
    `<!doctype html><style>
      .custom-control { position: relative; padding-left: 24px; margin: 12px 0; }
      .custom-control-input { position: absolute; left: 0; z-index: -1; width: 16px; height: 20px; opacity: 0; }
      .custom-control-label { display: inline-block; cursor: pointer; }
      .hidden-radio { display: none; }
    </style><body>
      <div class="custom-control">
        <input type="checkbox" class="custom-control-input" id="busy">
        <label class="custom-control-label" for="busy">Set yourself as busy</label>
      </div>
      <div>
        <input type="radio" class="hidden-radio" name="vis" id="vis_pub" value="public">
        <label for="vis_pub">Public visibility</label>
      </div>
      <div style="display:none">
        <input type="checkbox" class="custom-control-input" id="ghost">
        <label class="custom-control-label" for="ghost">Hidden panel option</label>
      </div>
      <div style="position:relative;width:160px;height:30px;margin-top:16px">
        <input type="checkbox" class="custom-control-input" id="covered_cb">
        <label class="custom-control-label" for="covered_cb">Covered option</label>
        <div role="dialog" aria-modal="true" style="position:absolute;inset:0;background:#eee">Modal</div>
      </div>
    </body>`,
  );
  await browser.close();
  const instance = await open(url);
  let page = await instance.observe();
  const labels = page.actions.map((a: { label: string }) => a.label);
  expect(labels).toContain("Set yourself as busy");
  expect(labels).toContain("Public visibility");
  expect(labels).not.toContain("Hidden panel option");

  await instance.act(
    find(page, (a) => a.label === "Set yourself as busy"),
    page,
  );
  expect(await instance.evaluate("document.getElementById('busy').checked")).toBe(true);

  page = await instance.observe();
  await instance.act(
    find(page, (a) => a.label === "Public visibility"),
    page,
  );
  expect(await instance.evaluate("document.getElementById('vis_pub').checked")).toBe(true);

  page = await instance.observe();
  await expect(
    instance.act(
      find(page, (a) => a.label === "Covered option"),
      page,
    ),
  ).rejects.toMatchObject({ changed: ["target_covered"] });
});

test("duplicate (role, label) actions receive disambiguating context without reading field values", async () => {
  const url = fixture(
    "duplicate_labels.html",
    `<!doctype html><body>
      <aside>
        <form>
          <div class="block">
            <div class="title"><span>Assignee</span> <a href="#assignee">Edit</a></div>
          </div>
          <div class="block">
            <div class="title"><span>0 Reviewers</span> <a href="#reviewers">Edit</a></div>
          </div>
          <div class="block">
            <div class="title"><span>Labels</span> <a href="#labels">Edit</a></div>
            <input type="password" value="TopSecretPw">
          </div>
          <button type="button">Save</button>
        </form>
      </aside>
    </body>`,
  );
  await browser.close();
  const page = await (await open(url)).observe();
  const edits = page.actions.filter((a: { label: string }) => a.label === "Edit");
  expect(edits.map((a: { context?: string }) => a.context)).toEqual(["Assignee", "0 Reviewers", "Labels"]);
  expect(JSON.stringify(page.actions)).not.toContain("TopSecretPw");
  const save = find(page, (a) => a.label === "Save");
  expect(save.context).toBeUndefined();
});

test("monaco code editor textarea accepts fill via its own view-lines while modals and unrelated covers still block", async () => {
  const url = fixture(
    "monaco_editor.html",
    `<!doctype html><body>
      <div class="monaco-editor" style="position:relative;width:400px;height:120px;border:1px solid #999">
        <textarea id="code_ta" class="inputarea" aria-label="Editor content" style="position:absolute;left:4px;top:4px;width:4px;height:16px">old()</textarea>
        <div id="view_lines" class="view-lines" style="position:absolute;inset:0;background:rgba(255,255,255,0.9)"
          onmousedown="event.preventDefault(); document.getElementById('code_ta').focus()">old()</div>
      </div>
      <div style="position:relative;width:300px;height:80px;margin-top:16px">
        <textarea id="plain_ta" aria-label="Plain notes" style="width:100%;height:100%"></textarea>
        <div style="position:absolute;inset:0;background:rgba(200,0,0,0.4)">Overlay</div>
      </div>
      <div id="covered_editor" class="monaco-editor" style="position:relative;width:300px;height:80px;margin-top:16px">
        <textarea id="blocked_ta" class="inputarea" aria-label="Blocked editor" style="position:absolute;left:4px;top:4px;width:4px;height:16px"></textarea>
        <div class="view-lines" style="position:absolute;inset:0"></div>
        <dialog open style="position:fixed;inset:0;width:100%;height:100%;margin:0;border:0;background:rgba(0,0,0,0.2)">Confirm</dialog>
      </div>
    </body>`,
  );
  await browser.close();
  const instance = await open(url);

  // Remove the full-screen modal first to test normal Monaco fill and plain covered textarea.
  await instance.evaluate("document.querySelector('dialog').remove()");
  let page = await instance.observe();
  await instance.act(
    find(page, (a) => a.kind === "fill" && a.label === "Editor content"),
    page,
    "newCode()",
  );
  expect(await instance.evaluate("document.getElementById('code_ta').value")).toBe("newCode()");

  // Unrelated div covering a normal textarea must still be rejected as target_covered.
  page = await instance.observe();
  await expect(
    instance.act(
      find(page, (a) => a.kind === "fill" && a.label === "Plain notes"),
      page,
      "nope",
    ),
  ).rejects.toMatchObject({ changed: ["target_covered"] });

  // A modal covering a Monaco editor must still be rejected as target_covered.
  await instance.evaluate(
    "const d=document.createElement('dialog'); d.open=true; d.textContent='Modal'; d.style.cssText='position:fixed;inset:0;width:100%;height:100%;margin:0'; document.body.append(d);",
  );
  page = await instance.observe();
  await expect(
    instance.act(
      find(page, (a) => a.kind === "fill" && a.label === "Editor content"),
      page,
      "blocked",
    ),
  ).rejects.toMatchObject({ changed: ["target_covered"] });

  // If clicking a widget surface does not focus its textarea, fail safely before sending keystrokes.
  await instance.evaluate("document.querySelector('dialog').remove()");
  page = await instance.observe();
  await expect(
    instance.act(
      find(page, (a) => a.kind === "fill" && a.label === "Blocked editor"),
      page,
      "shouldNotType",
    ),
  ).rejects.toThrow("Editor did not receive focus after click");
  expect(await instance.evaluate("document.getElementById('blocked_ta').value")).toBe("");
});

test("HOVER opens a hidden sidebar submenu without navigating, letting the next CLICK reach submenu items", async () => {
  const url = fixture(
    "hover_menu.html",
    `<!doctype html><style>
      .sub { display: none; }
      .nav-item.open .sub { display: block; }
    </style><body>
      <header>
        <a href="#content">Skip to content</a>
        <div><a href="#help">Help</a><ul class="sub"><li><a href="#docs">Docs</a></li></ul></div>
      </header>
      <aside>
        <ul>
          <li class="nav-item" onmouseenter="this.classList.add('open')">
            <a href="#repo-tree" onclick="document.title='tree'">Repository</a>
            <ul class="sub">
              <li><a href="#contributors" onclick="document.title='contributors'">Contributors</a></li>
            </ul>
          </li>
          <li><a href="#plain">Plain link</a></li>
        </ul>
      </aside>
    </body>`,
  );
  await browser.close();
  const instance = await open(url);
  let page = await instance.observe();
  expect(
    page.actions.some((a: { kind: string; label: string }) => a.kind === "hover" && a.label === "Repository"),
  ).toBe(true);
  expect(
    page.actions.some((a: { kind: string; label: string }) => a.kind === "hover" && a.label === "Skip to content"),
  ).toBe(false);
  expect(
    page.actions.some((a: { kind: string; label: string }) => a.kind === "hover" && a.label === "Plain link"),
  ).toBe(false);
  expect(page.actions.some((a: { label: string }) => a.label === "Contributors")).toBe(false);

  await instance.act(
    find(page, (a) => a.kind === "hover" && a.label === "Repository"),
    page,
  );
  expect(await instance.evaluate("document.title")).not.toBe("tree");

  page = await instance.observe();
  await instance.act(
    find(page, (a) => a.kind === "click" && a.label === "Contributors"),
    page,
  );
  expect(await instance.evaluate("document.title")).toBe("contributors");
});

test("a text field keeps its format hints even when a label names it", async () => {
  const url = fixture(
    "format_hints.html",
    `<!doctype html><body><form>
      <label>Delivery date <input id="date" placeholder="DD/MM/YYYY" pattern="\\d{2}/\\d{2}/\\d{4}"></label>
      <input id="named" placeholder="Order notes">
      <button type="button" placeholder="ignored">Save</button>
    </form></body>`,
  );
  await browser.close();
  const page = await (await open(url)).observe();
  const date = find(page, (a) => a.label === "Delivery date");
  expect(date).toMatchObject({ placeholder: "DD/MM/YYYY", pattern: "\\d{2}/\\d{2}/\\d{4}" });
  // A placeholder that already is the name is not repeated.
  expect(find(page, (a) => a.label === "Order notes").placeholder).toBeUndefined();
  expect(find(page, (a) => a.label === "Save").placeholder).toBeUndefined();
  const [elements] = actionSpace(page.actions);
  expect(render(page)).toContain('placeholder="DD/MM/YYYY"');
  expect(elements.find((e) => e.label === "Delivery date")?.placeholder).toBe("DD/MM/YYYY");
  // The host-facing MCP elements carry the same format hints, not only Jev and the CLI render.
  const hostItems = compactElements(page, { all: true }).items;
  expect(hostItems.find((item) => item.includes('"Delivery date"'))).toContain('placeholder="DD/MM/YYYY"');
  expect(hostItems.find((item) => item.includes('"Delivery date"'))).toContain('pattern="\\\\d{2}/\\\\d{2}/\\\\d{4}"');
});

test("a submit is marked only when its form holds an empty password field", async () => {
  const url = fixture(
    "password_submit.html",
    `<!doctype html><body>
      <form aria-label="Booking"><label>Password <input type="password" value="already-filled"></label><button>Book</button></form>
      <form aria-label="Sign in"><label>Email <input type="email"></label><label>Password <input type="password"></label><button>Sign in</button></form>
    </body>`,
  );
  await browser.close();
  const page = await (await open(url)).observe();
  expect(find(page, (a) => a.label === "Book").password_submit).toBeUndefined();
  expect(find(page, (a) => a.label === "Sign in").password_submit).toBe(true);
});

test("unlabeled inputs and selects inside table filter rows inherit column header labels without overriding explicit names", async () => {
  const url = fixture(
    "table_column_labels.html",
    `<!doctype html><body>
      <table>
        <thead>
          <tr>
            <th><a href="#sort-id">ID</a></th>
            <th>Created</th>
            <th>Status</th>
            <th><span style="display:none">hidden</span>Review</th>
            <th>Explicit</th>
          </tr>
          <tr class="filter">
            <td><input type="text" name="review_id"></td>
            <td>
              <div class="range-line"><span>From:</span><input type="text" name="created_from"></div>
              <div class="range-line"><span>To:</span><input type="text" name="created_to"></div>
            </td>
            <td><select name="status"><option>Approved</option><option>Pending</option></select></td>
            <td><input type="text" name="detail"></td>
            <td><input type="text" aria-label="Custom filter"></td>
          </tr>
        </thead>
      </table>
      <table>
        <thead>
          <tr><th colspan="2">Price Range</th></tr>
          <tr>
            <td><input type="text" name="min_price"></td>
            <td><input type="text" name="max_price"></td>
          </tr>
        </thead>
      </table>
    </body>`,
  );
  await browser.close();
  const instance = await open(url);
  const page = await instance.observe();
  expect(find(page, (a) => a.kind === "fill" && a.label === "ID")).toBeDefined();
  const created = page.actions.filter(
    (a: { kind: string; label: string }) => a.kind === "fill" && a.label === "Created",
  );
  expect(created.map((a: { context?: string }) => a.context)).toEqual(["From:", "To:"]);
  expect(
    page.actions.filter((a: { kind: string; label: string }) => a.kind === "select" && a.label.startsWith("Status → ")),
  ).toHaveLength(1);
  expect(find(page, (a) => a.kind === "fill" && a.label === "Review")).toBeDefined();
  expect(find(page, (a) => a.kind === "fill" && a.label === "Custom filter")).toBeDefined();
  expect(page.actions.some((a: { label: string }) => a.label === "Explicit")).toBe(false);
  expect(
    page.actions.filter((a: { kind: string; label: string }) => a.kind === "fill" && a.label === "Price Range"),
  ).toHaveLength(2);
  expect(await instance.fresh(page)).toBe(true);
});

test("accessible names exclude script, style, noscript, and template content", async () => {
  const url = fixture(
    "non_content_labels.html",
    `<!doctype html><body>
      <ul role="tablist">
        <li>
          <a id="tab_history" href="#history" role="tab">
            <span>Comments History</span>
            <script>var tabMarker = "LEAK_TAB_SCRIPT";</script>
            <style>.tab-marker { content: "LEAK_TAB_STYLE"; }</style>
          </a>
        </li>
      </ul>
      <button type="button" id="save_btn">
        <span>Save Changes</span>
        <script>console.log("LEAK_BTN_SCRIPT");</script>
        <style>.btn-marker { color: red; /* LEAK_BTN_STYLE */ }</style>
        <noscript>LEAK_BTN_NOSCRIPT</noscript>
        <template><span>LEAK_BTN_TEMPLATE</span></template>
      </button>
      <script id="ref_script">var refMarker = "LEAK_REF_SCRIPT";</script>
      <span id="ref_label">Labeled Action</span>
      <button type="button" id="ref_btn" aria-labelledby="ref_script ref_label"></button>
    </body>`,
  );
  await browser.close();
  const page = await (await open(url)).observe();
  const labels = page.actions.map((a: { label: string }) => a.label);
  expect(labels).toContain("Comments History");
  expect(labels).toContain("Save Changes");
  expect(labels).toContain("Labeled Action");
  for (const leak of [
    "LEAK_TAB_SCRIPT",
    "LEAK_TAB_STYLE",
    "LEAK_BTN_SCRIPT",
    "LEAK_BTN_STYLE",
    "LEAK_BTN_NOSCRIPT",
    "LEAK_BTN_TEMPLATE",
    "LEAK_REF_SCRIPT",
  ]) {
    expect(labels.some((label: string) => label.includes(leak))).toBe(false);
  }
});

test("a non-modal dialog hides only the background controls under it", async () => {
  const url = fixture(
    "non_modal_dialog.html",
    `<!doctype html><body>
    <button id="covered" style="position:absolute;left:40px;top:40px">Covered button</button>
    <button id="clear" style="position:absolute;left:40px;top:400px">Clear button</button>
    <div role="dialog" style="position:absolute;left:20px;top:20px;width:300px;height:150px;background:#fff">
      <button>Close cart</button>
    </div></body>`,
  );
  await browser.close();
  const page = await (await open(url)).observe();
  const labels = page.actions.map((a: { label?: string }) => a.label);
  expect(labels).toContain("Close cart");
  expect(labels).toContain("Clear button");
  expect(labels).not.toContain("Covered button");
});

test("a star rating of one-pixel radios under overlapping labels offers and checks each star", async () => {
  const stars = [1, 2, 3, 4, 5]
    .map(
      (n) => `<input type="radio" name="rating" id="r${n}">
      <label for="r${n}" title="${n} stars" style="position:absolute;left:0;top:0;width:${n * 18}px;height:28px;z-index:${7 - n}">
        <span style="position:absolute;width:1px;height:1px;overflow:hidden">${n} stars</span></label>`,
    )
    .join("");
  const url = fixture(
    "star_rating.html",
    `<!doctype html><body><style>input{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);margin:0}</style>
    <div style="position:relative;left:40px;top:40px;height:28px">${stars}</div></body>`,
  );
  await browser.close();
  const page = await (await open(url)).observe();
  const five = find(page, (a) => a.kind === "click" && a.label === "5 stars");
  await browser.act(five, page);
  expect(await browser.evaluate("document.querySelector('#r5').checked")).toBe(true);
});

test("an alert is dismissed and its message is handed out once", async () => {
  const url = fixture(
    "alert.html",
    `<!doctype html><body><button onclick="alert('We cannot add order history.')">Submit Comment</button></body>`,
  );
  await browser.close();
  const page = await (await open(url)).observe();
  await browser.act(
    find(page, (a) => a.label === "Submit Comment"),
    page,
  );
  await browser.observe();
  expect(browser.takeDialogs()).toEqual(["alert: We cannot add order history."]);
  expect(browser.takeDialogs()).toEqual([]);
});

test("a select whose aria-label repeats its described-by id is named by its label", async () => {
  const url = fixture(
    "described_select.html",
    `<!doctype html><body><label for="size">Size</label>
    <select id="size" aria-describedby="notice-AB12CD3" aria-label="notice-AB12CD3"><option>S</option><option>M</option></select></body>`,
  );
  await browser.close();
  const page = await (await open(url)).observe();
  expect(page.actions.some((a: { label?: string }) => a.label === "Size → M")).toBe(true);
});
