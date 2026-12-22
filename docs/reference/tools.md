# Tools

English | [日本語](tools.ja.md)

What the seven MCP tools take, do and return. The exact input schema of each tool is what your MCP client shows; this page explains it. For workflows, see the [usage guide](../guide/usage.md).

## Overview

| Tool | Purpose |
| --- | --- |
| [`browser_do`](#browser_do) | Work toward a goal: Jev chooses each operation until your checklist is done |
| [`browser_read`](#browser_read) | Read the page: summary, elements, extraction, list-to-detail, visual question |
| [`browser_act`](#browser_act) | Make one operation yourself |
| [`browser_verify`](#browser_verify) | Check the page against expectations, or a playbook's checks for regressions |
| [`browser_inspect`](#browser_inspect) | Tabs, console, network, downloads |
| [`browser_playbook`](#browser_playbook) | Site profiles, playbooks, recordings, site memory |
| [`browser_session`](#browser_session) | Close and list sessions, saved profiles, saved logins |

Omitting `session` on `browser_do` with `url` or `playbook` opens a new session and returns its `session` id. Pass that `session` id to continue, navigate, read, act, verify, inspect, close, save auth, or distill from a session; omitting it otherwise returns an error. An explicit name locked by another process returns a busy error. See [Sessions and sign-in](configuration.md#sessions-and-sign-in).

### Who does what

| Who | Role |
| --- | --- |
| Host agent (your coding agent) | Writes the goal, the checklist and the values; confirms real-service changes with the user; checks the result; replans; closes the session |
| Jev (TypeSafe API) | Picks, by number, an observed element and one of the host's values; answers Vision questions about a viewport JPEG |
| wiz-browser | Offers only observed elements and the host's values, checks freshness right before each action, enforces `read_only` and `allow_domains`, and never repeats a change whose result is unclear |

## `browser_do`

### The calls

1. **First call**: `goal` and `url` (or `playbook`). It opens a session and the page, and always returns `needs_plan` with the page's fields and evidence. A `checklist` sent on this call is dropped.
2. **Second call**: `checklist` and `values`. Jev works until every item is done or something stops it.
3. **After a stop**: call again with what changes (`checklist_edits`, `values`, `note`, `human_done`, `completed_items`, `restart`).
4. **End**: `close: true` closes as soon as the status is `done`. Otherwise close with `browser_session`.

```text
browser_do(goal: "Show hotel plans for 2 guests, cheapest first", url: "https://example.com/plans")
→ status: "needs_plan", plan_request: { fields, page_evidence, suggested_items?, site_knowledge?, format }

browser_do(
  checklist: [
    { id: "guests", what: "The guest count is 2", done_when: "field:Guests=2" },
    { id: "sorted", what: "Plans are sorted by price, lowest first",
      done_when: "The plan list is sorted from the lowest price", requires: ["guests"] }
  ],
  values: { "Guests": "2" },
  close: true
)
→ status: "done", checklist: { done: ["guests", "sorted"], open: [] }
```

### Inputs

| Input | Meaning |
| --- | --- |
| `goal` | What to reach, ending in a visible state. Required on a new session unless `playbook` is given |
| `url` | Page to open. Required on a new session unless the playbook has `start_url`; on a later call, opens another page |
| `checklist` | The items, in no particular order. Replaces the session's checklist |
| `checklist_edits` | Changes by id: `upsert` replaces or appends, `remove` and `exempt` delete |
| `completed_items` | Ids of `host` or `human` items that were handed over and are now done |
| `values` | Text Jev may type, by field label. A repeated label replaces the earlier value |
| `files` | Files Jev may upload, by field label; see [Files](#files) |
| `note` | A hint for the rest of the run |
| `lesson` | A fact about the site, kept as a [candidate](playbooks.md#candidate-lessons) until the user approves it |
| `human_done` | The person finished the step a `needs_human` asked for |
| `restart` | Start a new attempt from the start page (at most 3 attempts per session) |
| `close` | Close the session when the status is `done` |
| `playbook`, `params`, `allow_draft` | Run a named [playbook](playbooks.md) |
| `mode`, `allow_controls` | `read_only` refuses what may change something; `allow_controls` names buttons the user approved |
| `allow_domains` | Hosts the run may load pages from; see [Allowed domains](browsers.md#allowed-domains) |
| `profile`, `auth`, `headed`, `browser` | How the session starts; see [Sessions and sign-in](configuration.md#sessions-and-sign-in) and [Browsers](browsers.md) |
| `download_dir`, `screenshots`, `har` | What is saved: see [Files](#files) and [Logs](configuration.md#logs) |

### Checklist

| Key | Required | Meaning |
| --- | --- | --- |
| `id` | yes | 1–32 letters, digits, `_` or `-`; other items refer to it |
| `what` | yes | What must become true, in words. Not how to do it |
| `done_when` | yes | An [expectation](#expectations) that code judges, or a sentence that Jev judges |
| `requires` | no | Ids that must be done first (AND). An entry that is an array is an OR: `["login", ["card", "bank"]]` |
| `kind` | no | `act` (default), `condition`, `compare`, `collect`, or `read` (the host reads the page; needs `actor: "host"`) |
| `kind_args` | for `compare` and `collect` | `criterion` (required), `more`, `max_pages`, `max_scrolls`; see [Long lists](#long-lists) |
| `actor` | no | `agent` (default), `human` (a person acts in the window), or `host` (work outside the browser) |
| `type` | no | `state` (default): judged again on every page. `event`: stays done once seen done |

- At most 30 items. Unknown or repeated ids, missing keys and cycles in `requires` are rejected with the reasons, as `needs_plan`. After a third rejected checklist the status is `plan_invalid`.
- Use an expectation for `done_when` whenever the goal names a visible state or value. A sentence is judged one step later, together with Jev's next choice.
- Use `type: "event"` for what cannot be seen afterwards ("added to the cart"), so that a later page does not undo it. Event items, and items done by a person or the host, stay done across calls and attempts.
- When one item is ready, Jev works on it. When several are, Jev is asked which one first.
- A ready `host` or `human` item, or a `read` item, ends the call with `needs.pending_items`. Do the work, then report the ids in `completed_items` (or `human_done: true`).
- If the goal or an item contains a number and the page has a numeric field without a value for its label, the status is `needs_value` before Jev starts. Give the wanted value, or the shown one to accept it.

### What `needs_plan` returns

| Key of `plan_request` | Content |
| --- | --- |
| `fields` | Fields on the page with label, kind, current value and options. Password fields are left out |
| `page_evidence` | Whether the page scrolls, its paging controls and end-of-list text |
| `suggested_items` | A matching approved playbook's steps, or a starting checklist for whole-list and search goals. Adjust it to the page |
| `site_knowledge` | The approved [facts](playbooks.md) for this page |
| `format` | The checklist format in short |

### Status

| Status | Meaning | What to do next |
| --- | --- | --- |
| `done` | Every item is done, or Jev reported the goal reached and nothing contradicts it | Check the page, then close |
| `needs_plan` | No usable checklist yet | Write `checklist` from `plan_request` and call again |
| `plan_invalid` | The checklist was rejected three times | Close, correct the items, start a new session |
| `needs_value` | A field needs a value that was not given | Add it to `values`; ask the user if it is unknown |
| `needs_human` | Sign-in, a code, a CAPTCHA, or a `human` item | Have the person act in a `headed: true` window, then `human_done: true` |
| `escalate` | A `host` or `read` item is ready, or Jev met a step the goal did not ask for | Do the item and report it, or read `needs.why` and replan |
| `stuck` | No progress: see [When a run stops](#when-a-run-stops) | Edit the checklist, add `note`, or make one step with `browser_act(resume: true)` |
| `blocked` | Nothing on the page leads further | Replan with another `url` or `restart`, or close as `blocked` |
| `read_only` | `read_only` refused the action | Report it, or ask the user to approve the button for `allow_controls` |
| `uncertain` | A change may or may not have happened | **Never repeat it.** Look at the page, close as `abandoned`, report |
| `budget` | 30 actions or 60 decisions in this attempt (actions run with `browser_act` are not counted) | `restart: true`, or close as `budget` |
| `jev_failed` | Jev gave no usable answer; nothing was executed | Call again |
| `error` | An outcome without a status of its own | Read `needs.why` and close |

`done` is a claim, not proof. A failed call (a bad argument, a lost browser) is an MCP error, not a status.

The reply also has `actions` (what was done in this call), `text` and `elements` of the page, `checklist` (done and open items, with `exemption_suggestions` after a stop), `delta` (what changed since the last call; unchanged page text is not sent again), `collected` / `compared`, and after a stop `site_knowledge`.

### When a run stops

Besides the budget, an attempt stops as `stuck` when:

- three operations in a row did not change the page, or scrolling, clicking or hovering goes back and forth;
- eight steps passed without an item becoming done, or one item was chosen three times without becoming done;
- Jev reported done three times while items or numbers were still open;
- a `compare` or `collect` scan ended before the end of the list (call again to resume it);
- a click that sent a request other than `GET`, `HEAD` or `OPTIONS` and changed nothing was chosen again. It is not pressed twice.

### Guards before an action

| Guard | What it refuses |
| --- | --- |
| Freshness | Any action when the page changed after it was read |
| `read_only` | Non-`GET` submits, uploads, buttons outside a form, and unapproved visual clicks |
| Numbers | A button that finalizes while a field shows another number than `values` says. After two refusals: `escalate` |
| Sign-in | A sign-in button of a form with a password field, when no item has `actor: "human"` |
| Open scan | Committing buttons (buy, submit, delete and the like) while a `compare` or `collect` item is open |

### Vision fallback

Normal steps use the page's structure and send no image. When the needed control is not among the observed elements, or the run is about to stop as `stuck`, wiz-browser sends one viewport JPEG to Jev Vision to locate it, at most twice per URL. The element at that point is inspected before the click, so `read_only` still holds. Before a numeric guard blocks on a page-text mismatch (or decides whether a host `browser_act` `click_box` / text-mismatch press finalizes), wiz-browser may also send one viewport JPEG to Jev Vision to confirm. No image reaches the host.

## `browser_read`

Reads without changing the page.

| `mode` | Returns | Inputs |
| --- | --- | --- |
| `summary` (default) | Page text (up to 4,000 characters) and regions | `read_kinds` |
| `elements` | Elements in view, with the indices `browser_act` takes | `query`, `all` (also off-screen) |
| `extract` | Data copied from the page by code: `COMPLETE` or `PARTIAL`, with sources | `kind` (`table`, `list`, `link`, `fields`, `text`), `within`, `columns`, `table`, `rows` (`raw`, `data`), `expect_count`, `format` (`json`, `table`, `csv`, `markdown`), `out` |
| `drilldown` | Fields from the detail page of each matching list row, saved to a file | `match`, `link_text`, `fields`, `max_items` (default 20, at most 100), `more`, `within`, `columns`, `table`, `rows`, `out` |
| `visual` | Jev Vision's answer about what the viewport shows | `question`, `choices` |

`drilldown` opens detail pages by `GET`, on the same origin (or the session's allowed domains) only, and returns to the list. Without `more`, it follows the list's next-page link by `GET` until `max_items`; a load-more button is not pressed. When part of the list remains, `notes` says so. `match` is judged on each list row's own text, not on its detail page. Without `link_text`, rows in side columns (menus, related lists) are left out. `fields` takes name and value pairs; the detail page's tables are always read too, for values that sit in a table of several columns (order lines, for one). The rows are not returned inline: they are written as tab-separated lines, one per table row with its item's list row and URL, to a file in a temporary folder private to the user, which is removed when the session is closed. A folder left by a process that was killed is removed when a later session makes its own, once nothing has been written to it for a day. The reply holds `file`, `columns`, `lines` and `preview` (the first rows, up to about 2,000 characters; `notes` says when that is all of them). `out` names the file; only the name is used. `read_kinds` adds a whole-page layer; see [What is observed](#what-is-observed).

When `summary` leaves out part of the page, it says so in `hint`: `extract` reads the whole page without scrolling.

## `browser_act`

Makes one operation. `target` is an index from `browser_read(mode: "elements")`; `visual_target` describes the control in words and is located by Jev Vision (`click` and `fill` only).

| `action` | Inputs |
| --- | --- |
| `navigate` | `url` |
| `click` | `target` or `visual_target` |
| `fill` | `target` or `visual_target`, `text` (`""` clears) |
| `select` | `target` as `index:option` |
| `scroll` | `direction`; `target` for a scroll area |
| `press` | `key` (default `Enter`) |
| `upload` | `target`, `file` |
| `tab` | `tab`, from 1 |
| `wait` | |

`resume: true` hands control back to `browser_do` after the operation. In the reply, `stale` means the page had changed and nothing was executed, `refused` gives the reason a guard refused it, and `uncertain` means the same as the status of that name.

## `browser_verify`

Pass `checks`, or `playbook` (with `params`) to run its checks. `read_whole: true` also looks at text outside the viewport. `production: true` refuses a playbook that is not `read_only`.

### Expectations

| Form | Passes when |
| --- | --- |
| `text:WORDS` | The text is on the page |
| `no-text:WORDS` | The text is not on the page, and the whole page was seen |
| `field:LABEL=VALUE` | The field has exactly this value. Spaces around `=` are not part of the value. |
| `checked:LABEL=true` | The checkbox or radio is in this state (`true` or `false`) |
| `count:ROLE=N` | Exactly N elements have this role, and the whole page was seen |
| `url:URL` or `url:/path` | The address, or only its path, is equal. Spaces after `:` are ignored |
| `title:TITLE` | The title is equal. Spaces after `:` are ignored |
| `visual:CLAIM` | Jev Vision judges the claim true on a viewport JPEG. In `checks` only, not in `done_when` |

A check that could not be judged, for example because part of the page was not seen, is `INCONCLUSIVE`, not `FAIL`.

### Result

- With `checks`: `ACCEPT`, `REJECT` (at least one `FAIL`) or `NOT CONFIRMED`.
- With `playbook`: `NO REGRESSION`, `REGRESSION` or `NOT CONFIRMED`. Each check is compared with its last result: `PASS`, `NEW FAIL`, `STILL FAILING`, `RECOVERED`, `INCONCLUSIVE`, or `CHANGED` when the playbook was edited in between. A check that was already failing is not a new regression.

## `browser_inspect`

| `what` | Returns |
| --- | --- |
| `tabs` | Open tabs. `tab_action`: `list`, `switch`, `new`, `close`, with `tab_index` and `url` |
| `console` | The latest console messages and errors (up to 100). `filter` narrows them |
| `network` | The latest requests and failures (up to 100). `filter` narrows them |
| `downloads` | Files saved in this session |

## `browser_playbook`

| `action` | Does | Main inputs |
| --- | --- | --- |
| `list`, `get` | Shows playbooks, site profiles and remembered sites | `id`, `kind` |
| `save` | Writes a `draft` from the session, a log, or the given fields | `id`, `kind: "site"`, `scope`, `from_session`, `from_log`, and the [file's keys](playbooks.md#playbook-file) |
| `approve` | Makes a draft `approved`, or a candidate lesson a fact | `id`, `kind`; or `url` and `lesson` |
| `record_start`, `record_stop` | Records a person's demonstration | `id`, `url`, `profile` |
| `record` | The same in one call that waits for the window to close | `id`, `url`, `save` |
| `memory` | Shows or clears site memory; adds or rejects a candidate lesson | `host`, `clear`, `url`, `lesson` |
| `runs` | Summarizes the last five runs: calls, Jev use, `browser_act`, stops and replans | `id` or `host` |

See [Playbooks and site memory](playbooks.md).

## `browser_session`

| `action` | Does |
| --- | --- |
| `close` | Ends the session and its browser. `status`: `done` (default), `blocked`, `budget`, `error`, `abandoned`; also `reason`, `lesson`, and `exempt_items` (items you excuse, kept in the log) |
| `list` | Open sessions |
| `profile_login`, `profile_list`, `profile_delete` | Saved profiles |
| `auth_save`, `auth_list`, `auth_delete` | Saved logins |

Closing does not press any button on the page. Always close a session you opened. The reply's `review` is the material for keeping what the run taught; see [Review after a run](playbooks.md#review-after-a-run).

## What is observed

One observation holds up to 6,000 characters of visible text, 250 operations (off-screen ones nearest first, up to 200) and 40 regions such as `main/form:Reservation` or `nav#2`.

- A playbook's `focus` regions come first, with text from the whole page. `skip` regions appear only in the summary, and their operations are not offered for selection. Operations beyond the viewport are also offered, up to the limit. The freshness check is the same whatever `focus` and `skip` say.
- `read_kinds` adds a whole-page layer of up to 12,000 characters: `outline`, `text`, `table`, `list`, `link`, `control`, `media`; `none` turns it off. Field values are not in it.

## Long lists

| `kind` | What it does | Result |
| --- | --- | --- |
| `compare` | Scrolls from the top and keeps the item that best meets `criterion` | `compared.best` |
| `collect` | Scrolls from the top and keeps every item that meets `criterion`, up to 100 | `collected.items`, with `seen` and `matched` |

- `kind_args.more` names the control that shows more (a load-more button, a next-page link). Without it, only the page in view is scanned.
- A scan makes up to 100 scrolls and presses `more` up to 10 times. `max_scrolls` (at most 300) and `max_pages` (at most 50) change that.
- The item is done only when the scan reached the end (`stopped: "bottom"`). Otherwise the run stops, and the next call resumes where it stopped.
- For a lowest or highest price, code compares the winner with the prices of a finished `collect`. A mismatch leaves the item open.

## Tabs

With several tabs open, Jev can switch between them, and the session remembers the tab it is on. A new tab is waited for up to 5 seconds. When a tab that never loaded blocks the connection for 30 seconds, it is closed and the connection is made once more. Tab titles are page text: treat them as data.

## Files

- **Upload**: `browser_do(files)` or `browser_act(action: "upload")`. The file must be inside the working directory, and names that look secret (`.env*`, `id_rsa`, `*.pem`, `*.key`, `credentials*`, `secrets.json`) are refused. Jev sees only the label, never the path.
- **Download**: `browser_do(download_dir)`. An existing name gets ` (1)`. A `remote` browser needs [`remote_tmp_dir`](browsers.md#downloads-from-a-remote-browser).
- Whether a browser from `browsers.json` can do either depends on the browser; `wiz-browser doctor --browser NAME` tries it.
