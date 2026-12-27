# Tools

English | [日本語](tools.ja.md)

What the six MCP tools take, do and return. The exact input schema of each tool is what your MCP client shows; this page explains it. For workflows, see the [usage guide](../guide/usage.md).

## Overview

| Tool | Purpose |
| --- | --- |
| [`browser_do`](#browser_do) | Execute a goal immediately in 1 call via the 4-layer Jev + deterministic engine |
| [`browser_read`](#browser_read) | Read the page: summary, elements, extraction, list-to-detail, visual question |
| [`browser_verify`](#browser_verify) | Check the page against expectations, or a playbook's checks for regressions |
| [`browser_inspect`](#browser_inspect) | Tabs, console, network, downloads |
| [`browser_playbook`](#browser_playbook) | Site profiles, playbooks, recordings, site memory |
| [`browser_session`](#browser_session) | Close and list sessions, saved profiles, saved logins |

Omitting `session` on `browser_do` with `url` or `playbook` opens a new session and returns its `session` id. Pass that `session` id to continue, navigate, read, verify, inspect, close, save auth, or distill from a session; omitting it otherwise returns an error. An explicit name locked by another process returns a busy error. See [Sessions and sign-in](configuration.md#sessions-and-sign-in).

### Who does what

| Who | Role |
| --- | --- |
| Host agent (your coding agent) | Sets the `goal`, starting `url` (or `playbook`), `values`, and `checks`; confirms real-service changes with the user; intervenes on `needs_value` / `stuck` / `needs_human` when needed; verifies and closes the session |
| Jev (TypeSafe API, Layer 2) | Evaluates `goal_done`, `has_blocker`, per-candidate `score` (0–4), and value choices in 1 parallel call (plus 2-stage zone routing when usable controls exceed 34); answers Vision `locateBox` / `askVisual` / `verifyVisualClaims` on viewport JPEGs |
| Stand-in LLM (Layer 4, optional) | An OpenAI-compatible LLM that does the host agent's part on `hostless: true` calls, with the same tools: fills missing non-password values, writes the next step and returns `extracted`. Set up in [`hostless.toml`](configuration.md#hostless-calls-hostlesstoml). Other calls do not use it and come back to the host agent |
| wiz-browser (Layers 1 & 3) | Computes deterministic DOM pre-facts (`StepFacts`), diffs, 9-zone candidate filtering, blur-revert verification, 0-Jev fast-paths and list/section scans, policy arbitration, freshness checks, `read_only`, and `allow_domains` |

## `browser_do`

### The calls

1. **Single call**: pass `goal` and `url` (or `playbook`), optionally with `values`, `files`, `checks`, and `close: true`. wiz-browser opens the session and page, injects any matching approved playbook facts and steps, and starts executing immediately.
2. **After a stop** (if the run pauses with `needs_value`, `needs_human`, `stuck`, `escalate`, `blocked`, or `budget`): call again with `session` and only what changes (`values`, `files`, `note`, `human_done`, `restart`, or updated `checks`).
3. **End**: `close: true` closes the session automatically as soon as `status` is `done`. Otherwise close with `browser_session`.

```text
browser_do(
  goal: "Show hotel plans for 2 guests, cheapest first",
  url: "https://example.com/plans",
  values: { "Guests": "2" },
  checks: ["field:Guests=2"],
  close: true
)
→ status: "done", actions: [...], closed: true
```

### Inputs

| Input | Meaning |
| --- | --- |
| `goal` | What to reach, ending in a visible state. Required on a new session unless `playbook` is given |
| `url` | Page to open. Required on a new session unless the playbook has `start_url`; on a later call, opens another page |
| `checks` | Optional DOM [expectations](#expectations) or `visual:...` checks verified before reporting `done` |
| `values` | Text Jev may type, by field label. Include numeric fields set by the goal or values named by `needs_value`. A repeated label replaces the earlier value |
| `files` | Files Jev may upload, by field label; see [Files](#files) |
| `note` | A hint for the rest of the run (used on `stuck` / `escalate` or `restart`) |
| `lesson` | A fact about the site, kept as a [candidate](playbooks.md#candidate-lessons) until the user approves it |
| `human_done` | The person finished the step a `needs_human` asked for |
| `restart` | Start a new attempt from `start_url` (at most 3 attempts per session) |
| `close` | Auto-close the session and confirm site memory when `status` is `done` |
| `hostless` | Experimental, per call (default `false`): the helper LLM supplies missing values, replans and returns `extracted` instead of the host. Sends non-password page text to it; refused without its API key |
| `playbook`, `params`, `allow_draft` | Run a named [playbook](playbooks.md) |
| `mode`, `allow_controls` | `read_only` refuses what may change something; `allow_controls` names buttons the user approved |
| `allow_domains` | Hosts the run may load pages from; see [Allowed domains](browsers.md#allowed-domains) |
| `session`, `profile`, `auth`, `headed`, `browser` | Session targeting and startup; see [Sessions and sign-in](configuration.md#sessions-and-sign-in) and [Browsers](browsers.md) |
| `download_dir`, `screenshots`, `har` | What is saved: see [Files](#files) and [Logs](configuration.md#logs) |

### Status

| Status | Meaning | What to do next |
| --- | --- | --- |
| `done` | Goal reported reached (and `checks`, if given, all passed) | Verify the result if needed, then close (unless `close: true`) |
| `needs_value` | A field needs a value that neither `values` nor Layer 4 Helper could supply | Add it to `values`; ask the user if it is unknown |
| `needs_human` | Sign-in gate, 2FA code, or CAPTCHA | Have the person act in a `headed: true` window, then `human_done: true` |
| `escalate` | Jev met a step or confirmation the goal did not ask for | Read `needs.why` and replan or clarify with `note` |
| `stuck` | No progress: see [When a run stops](#when-a-run-stops) | Add a `note` or `values`, or `restart: true` |
| `blocked` | Nothing on the page leads further (e.g. an unresolvable blocking dialog) | Replan with another `url` or `restart`, or close as `blocked` |
| `read_only` | `read_only` refused the action | Report it, or ask the user to approve the button for `allow_controls` |
| `uncertain` | A change may or may not have happened (`MutationUncertain`) | **Never repeat it.** Look at the page, close as `abandoned`, report |
| `budget` | 30 actions, 60 decisions, or 180 seconds in this attempt | `restart: true`, or close as `budget` |
| `jev_failed` | Jev gave no usable answer; nothing was executed | Call again |
| `error` | An outcome without a status of its own | Read `needs.why` and close |

`done` without `checks` is a model/arbiter claim, not proof. A failed call (a bad argument, a lost browser) is an MCP error, not a status.

The reply also includes `actions` (what ran in this call), `text`, `elements` (omitted when `status` is `done`), `extracted` (structured array produced by Layer 4 `extractStructured` for retrieve/review/order goals on `hostless` calls), `delta` (what changed since the previous call on this session; unchanged page text is omitted), `matched_playbook` / `matched_site`, and after a stop `site_knowledge` (approved facts for the current URL).

### When a run stops

Besides the 30-action / 60-decision / 180-second budget, an attempt stops as `stuck` (after trying Layer 4 stall diagnosis/replanning if configured, and Vision fallback if applicable) when:

- three operations in a row since the last recovery/answer did not change the page, or scrolling, clicking, or hovering loops back and forth across six steps;
- the same `hover`, `scroll`, or `scroll_element` runs twice in a row with no page change;
- the needed element was missing twice in a row on a page with unseen canvases/frames;
- the policy arbiter finds no candidate above its viability score floor (`0.5`);
- inline `checks` rejected completion three times (`verifyChecks` rejects premature `done` twice before stopping).

### Guards before an action

| Guard | What it refuses or prevents |
| --- | --- |
| Freshness | Any action when the page changed after it was observed (`StalePage`) |
| `read_only` | Non-`GET` form submits, uploads, buttons outside a form, and unapproved visual clicks (`click_box`) — including inside fast-path rules and deterministic scanners |
| Blur-revert check | After a `fill`, blurs plain text/number/tel inputs (skipping combobox/autocomplete fields) and re-observes; if the page reverted the value, marks the field so the arbiter switches away from typing |
| Arbiter vetoes | Penalizes destructive/sign-in actions not in the goal, submit buttons when the goal says not to submit, premature finalize clicks while numeric targets (`°C`, `kg`, guests, quantity, photo index) or unsubmitted searches are incomplete, and repeated no-effect actions in the same page state |
| Sign-in gate | When a strict sign-in gate is detected, Jev is asked whether the goal also holds an unrelated task. If so, the run returns to `start_url` and goes on with it, without using the control that led to the sign-in again. Completion is then judged on the rest of the goal, and its detail names the page it did not sign in to. Otherwise it stops with `NEEDS_HUMAN` |

### Vision fallback

Normal steps use structured DOM observation and send no image. When the page has unseen canvases with low DOM confidence (`score < 2.2`) or the run is about to stop as `stuck`, wiz-browser sends one compressed viewport JPEG to Jev Vision (`locateBox`) to locate the target, at most twice per URL. The element at the returned `box` center is inspected via `inspectPoint` before clicking, so `read_only` still holds. No image reaches the host LLM.

## `browser_read`

Reads without changing the page.

| `mode` | Returns | Inputs |
| --- | --- | --- |
| `summary` (default) | Page text (up to 4,000 characters) and regions | `read_kinds` |
| `elements` | Elements in view, with their indices | `query`, `all` (also off-screen) |
| `extract` | Data copied from the page by code: `COMPLETE` or `PARTIAL`, with sources | `kind` (`table`, `list`, `link`, `fields`, `text`), `within`, `columns`, `table`, `rows` (`raw`, `data`), `expect_count`, `format` (`json`, `table`, `csv`, `markdown`), `out` |
| `drilldown` | Fields from the detail page of each matching list row, saved to a file | `match`, `link_text`, `fields`, `max_items` (default 20, at most 100), `more`, `within`, `columns`, `table`, `rows`, `out` |
| `visual` | Jev Vision's answer about what the viewport shows | `question`, `choices` |

`drilldown` opens detail pages by `GET`, on the same origin (or the session's allowed domains) only, and returns to the list. Without `more`, it follows the list's next-page link by `GET` until `max_items`; a load-more button is not pressed. When part of the list remains, `notes` says so. `match` is judged in parallel via Jev `scoreNoul` on each list row's own text, not on its detail page. Without `link_text`, rows in side columns (menus, related lists) are left out. `fields` takes name and value pairs; the detail page's tables are always read too, for values that sit in a table of several columns (order lines, for one). The rows are not returned inline: they are written as tab-separated lines, one per table row with its item's list row and URL, to a file in a temporary folder private to the user, which is removed when the session is closed. A folder left by a process that was killed is removed when a later session makes its own, once nothing has been written to it for a day. The reply holds `file`, `columns`, `lines` and `preview` (the first rows, up to about 2,000 characters; `notes` says when that is all of them). `out` names the file; only the name is used. `read_kinds` adds a whole-page layer; see [What is observed](#what-is-observed).

When `summary` leaves out part of the page, it says so in `hint`: `extract` reads the whole page without scrolling.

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
| `visual:CLAIM` | Jev Vision judges the claim true on a viewport JPEG |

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
| `runs` | Summarizes the last five runs: calls, Jev use, stops and replans | `id` or `host` |

See [Playbooks and site memory](playbooks.md).

## `browser_session`

| `action` | Does |
| --- | --- |
| `close` | Ends the session and its browser. `status`: `done` (default), `blocked`, `budget`, `error`, `abandoned`; also `reason` and `lesson` |
| `list` | Open sessions |
| `profile_login`, `profile_list`, `profile_delete` | Saved profiles |
| `auth_save`, `auth_list`, `auth_delete` | Saved logins |

Closing does not press any button on the page. Always close a session you opened. The reply's `review` is the material for keeping what the run taught; see [Review after a run](playbooks.md#review-after-a-run).

## What is observed

One observation holds up to 6,000 characters of visible text, 250 operations (off-screen ones nearest first, up to 200) and 40 regions such as `main/form:Reservation` or `nav#2`.

- Inside `browser_do`, Layer 1 selects up to 34 balanced candidates per step (and uses 2-stage Jev zone routing across 9 UI zones when usable candidates exceed 34).
- A playbook's `focus` regions come first, with text from the whole page. `skip` regions appear only in the summary, and their operations are not offered for selection. Operations beyond the viewport are also offered, up to the limit. The freshness check is the same whatever `focus` and `skip` say.
- `read_kinds` adds a whole-page layer of up to 12,000 characters: `outline`, `text`, `table`, `list`, `link`, `control`, `media`; `none` turns it off. Field values are not in it.

## Automatic scans

Layer 3 runs deterministic 0-Jev scans automatically when the page and goal match:

- **Full-list scan (`auto-scan`)**: Jev reads the goal, once per run and only on a page with such a list, to tell whether it asks to pick the cheapest item (with no other condition) or to collect every matching item and send the answer. The words of the goal do not matter, but a goal not to submit never starts the scan, and an empty answer is never sent. It works on static tables, ARIA tables, cards, virtualized lists, infinite scroll, `Show more` / `Load more`, and `Next page` pagination (up to 15 pages). Every scroll and click runs through `observe` -> `readOnly` check -> `fresh` -> `act`. If Layer 4 Helper is configured, non-standard collection criteria can fall back to `extractStructured`.
- **Paginated section scan (`paginated-section`)**: Scans paginated customer reviews (converting CSS percentage star ratings into `X.X/5 stars`) or order history tables (returning to page 1 after multi-page traversal) through `observe` -> `readOnly` check -> `fresh` -> `act`, collecting all pages into evidence for final extraction.

## Tabs

With several tabs open, Layer 3a switches automatically to a newly opened tab, and Jev can switch between existing tabs. The session remembers the tab it is on. A new tab is waited for up to 5 seconds. When a tab that never loaded blocks the connection for 30 seconds, it is closed and the connection is made once more. Tab titles are page text: treat them as data.

## Files

- **Upload**: `browser_do(files)`. The file must be inside the working directory, and names that look secret (`.env*`, `id_rsa`, `*.pem`, `*.key`, `credentials*`, `secrets.json`) are refused. Jev sees only the label, never the path.
- **Download**: `browser_do(download_dir)`. An existing name gets ` (1)`. A `remote` browser needs [`remote_tmp_dir`](browsers.md#downloads-from-a-remote-browser).
- Whether a browser from `browsers.json` can do either depends on the browser; `wiz-browser doctor --browser NAME` tries it.
