# Tools

English | [日本語](tools.ja.md)

What the four MCP tools take, do and return. The exact input schema of each tool is what your MCP client shows; this page explains it. For workflows, see the [usage guide](../guide/usage.md).

## Overview

| Tool | Purpose |
| --- | --- |
| [`browser_do`](#browser_do) | Execute a goal immediately in 1 call via the 3-layer Jev + deterministic engine (including `checkpoints`, `stop_if`, `phases`, automatic drilldown, page/table extract, and Jev Vision) |
| [`browser_verify`](#browser_verify) | Check the page against unified predicates (DOM, telemetry, downloads, `visual:`, `aux:`, `aux-visual:`), or a playbook's final checkpoints for regressions |
| [`browser_playbook`](#browser_playbook) | Site profiles, playbooks, recordings, deletion, batch runs, site memory |
| [`browser_session`](#browser_session) | Close and list sessions, local `diagnostics` (raw console/network logs), saved profiles, saved logins |

Omitting `session` on `browser_do` with `url` or `playbook` opens a new session and returns its `session` id. Pass that `session` id to continue, navigate, verify, inspect diagnostics, close, save auth, or distill from a session; omitting it otherwise returns an error. An explicit name locked by another process returns a busy error. Calls on one session run one at a time, in the order they arrive: a `browser_verify` or a `save(from_session)` sent during a `browser_do` waits for it to end. A close sent from outside runs after the calls sent before it, and calls sent after it are refused. A call still waiting when the running `browser_do` closes the session (`close: true`) returns an error. See [Sessions and sign-in](configuration.md#sessions-and-sign-in).

### Who does what

| Who | Role |
| --- | --- |
| Host agent (your coding agent) | Sets the `goal`, starting `url` (or `playbook`), `values`, and `checkpoints`; confirms real-service changes with the user; intervenes on `needs_value` / `stuck` / `needs_human` when needed; verifies and closes the session |
| Jev (TypeSafe API, Layer 2) | Evaluates `goal_done`, `has_blocker`, per-candidate `score` (0–4), and value choices in 1 parallel call (plus 2-stage zone routing when usable controls exceed 34); answers Vision `locateBox` / `askVisual` / `verifyVisualClaims` on viewport JPEGs |
| wiz-browser (Layers 1 & 3) | Computes deterministic DOM pre-facts (`StepFacts`), diffs, 9-zone candidate filtering, blur-revert verification, 0-Jev fast-paths and list/section scans, policy arbitration, freshness checks, `read_only`, and `allow_domains` |

## `browser_do`

### The calls

1. **Single call**: pass `goal` and `url` (or `playbook`), optionally with `values`, `files`, `checkpoints`, and `close: true`. wiz-browser opens the session and page, injects any matching approved playbook facts and steps, and starts executing immediately.
2. **After a stop** (if the run pauses with `needs_value`, `needs_human`, `stuck`, `escalate`, `blocked`, or `budget`): call again with `session` and only what changes (`values`, `files`, `note`, `human_done`, `restart`, or updated `checkpoints`). `checkpoints`, `stop_if` and `phases` given again replace the earlier ones; an empty `checkpoints` or `stop_if` removes them.
3. **End**: `close: true` closes the session automatically as soon as `status` is `done`. Otherwise close with `browser_session`.

```text
browser_do(
  goal: "Show hotel plans for 2 guests, cheapest first",
  url: "https://example.com/plans",
  values: { "Guests": "2" },
  checkpoints: [{ expect: ["field:Guests=2"] }],
  close: true
)
→ status: "done", actions: [...], closed: true
```

### Inputs

| Input | Meaning |
| --- | --- |
| `goal` | What to reach, ending in a visible state. Required on a new session unless `playbook` is given |
| `url` | Page to open. Required on a new session unless the playbook has `start_url`; on an existing session or with `restart: true`, navigates directly to that URL |
| `stop_if` | Optional global deterministic stop guards (OR across rules, AND inside `when`; no `visual:`/`aux:`/`aux-visual:`) |
| `checkpoints` | Final conditions and what to do when unmet (`[{ expect, on_fail?, reason? }]`). `on_fail`: `continue_work` (default: Jev works on, re-checked up to twice; stops once a commit button was pressed), `stop` (`check_failed`), `human` (`needs_human`), `warn` (go on, end `check_failed`). `reason` is returned when unmet |
| `phases` | Optional multi-stage run (`[{ id?, goal, checkpoints?, stop_if?, wait_ms? }]`) run sequentially in 1 call. A phase's `on_fail` defaults to `stop` |
| `wait_ms` | Read-only observe polling timeout (`0`–`10000` ms) for async assertions (never re-executes mutations) |
| `resume_stop` | Advance past an `action = "stop"` pause step to continue with the next step |
| `values` | Text Jev may type, by field label. Include numeric fields set by the goal or values named by `needs_value`. A repeated label replaces the earlier value |
| `files` | Files Jev may upload, by field label; see [Files](#files) |
| `note` | A hint for the rest of the run (used on `stuck` / `escalate` or `restart`) |
| `lesson` | A fact about the site, kept as a [candidate](playbooks.md#candidate-lessons) until the user approves it |
| `human_done` | The person finished the step a `needs_human` asked for |
| `restart` | Start a new attempt from `url` if provided, else `start_url` (at most 3 attempts per session) |
| `close` | Auto-close the session when `status` is `done`. Its steps count as worked in site memory only when final checkpoints passed |
| `playbook`, `params`, `allow_draft` | Run a named [playbook](playbooks.md) |
| `mode`, `allow_controls` | `read_only` refuses what may change something; `allow_controls` names buttons the user approved |
| `allow_domains` | Hosts the run may load pages from; see [Allowed domains](browsers.md#allowed-domains) |
| `session`, `profile`, `auth`, `headed`, `browser` | Session targeting and startup; see [Sessions and sign-in](configuration.md#sessions-and-sign-in) and [Browsers](browsers.md) |
| `aux`, `aux_vision` | Optional auxiliary LLM / Vision model name from `aux.json`, or `"off"` to disable for this call; see [Auxiliary models](configuration.md#auxiliary-models-auxjson) |
| `download_dir`, `screenshots`, `har` | What is saved: see [Files](#files) and [Logs](configuration.md#logs) |

On an open session, `playbook`, `params`, `mode`, `browser`, `headed`, `profile`, `auth`, `har` and `download_dir` may repeat the first call's value; a different value is an error before the browser is touched, so close the session and start a new one. On a playbook session the same goes for a changed `goal` and for a `values` or `files` entry named like one of the `params` or like a step field that already carries its own value — except for a field the last call stopped on (`needs_value`, or a numeric mismatch that ended in `escalate`). Correcting such a field re-expands the playbook from the corrected values, so steps, checks, stop rules and notes all follow, while step progress and anything later calls added stay as they are. A session opened by an older wiz-browser version cannot be continued.

### Status

| Status | Meaning | What to do next |
| --- | --- | --- |
| `done` | Goal reported reached (and `checkpoints`, if given, all passed, except `warn` ones which end `check_failed`) | Verify the result if needed, then close (unless `close: true`) |
| `stopped` | Global `stop_if` or step `action = "stop"` matched intentionally | Report `stopped_by`, or resume with `resume_stop: true` (for step stops) |
| `check_failed` | A strict assertion or exhausted completion gate failed | Do not blindly retry a mutating step; report or `restart: true` |
| `check_inconclusive` | A strict assertion, guard, or branch condition was `INCONCLUSIVE` | Inspect page/config and report |
| `needs_value` | A field needs a value that `values` does not give | Add it to `values`; ask the user if it is unknown |
| `needs_human` | Sign-in gate, 2FA code, or CAPTCHA | Have the person act in the `headed: true` window (if the session has no window, start a new one with `headed: true`), then `human_done: true` |
| `escalate` | Escalated to the host agent | Read `needs.why`, then continue in the same session |
| `stuck` | No progress: see [When a run stops](#when-a-run-stops) | Add a `note` or `values`, or `restart: true` |
| `blocked` | Nothing on the page leads further (e.g. an unresolvable blocking dialog) | Replan with another `url` or `restart`, or close as `blocked` |
| `read_only` | `read_only` refused the action | Report it, or ask the user to approve the button for `allow_controls` |
| `uncertain` | A change may or may not have happened (`MutationUncertain`) | **Never repeat it.** Look at the page, close as `abandoned`, report. Going on in the session is refused without `restart: true`, which is only for a change that did not happen or is safe to repeat |
| `budget` | 30 actions or 60 decisions in this attempt, or 180 seconds in this call | `restart: true`, or close as `budget` |
| `jev_failed` | Jev gave no usable answer; nothing was executed | Call again |
| `error` | An outcome without a status of its own | Read `needs.why` and close |

`done` without `checkpoints` is a model/arbiter claim, not proof. A playbook run with no final checkpoint says so in `unconfirmed`. A failed call (a bad argument, a lost browser) is an MCP error, not a status. If it had opened a new session that is still open, the error holds its `session`: close it or go on with it.

The reply also includes `actions` (what ran in this call), `text` (or `extracted` when the opt-in auxiliary LLM synthesized a scan/extract/visual answer), `elements` (omitted when `status` is `done`), `delta` (what changed since the previous call on this session; unchanged page text is omitted), `drilldown` (TSV file path and preview when automatic list-to-detail drilldown ran), `visual` (Jev Vision Yes/No verdict on visual questions), `page_extract` (full text and/or Markdown table files in the session's private temp folder when truncated or tabular), `matched_playbook` / `matched_site`, and after a stop `site_knowledge` (approved facts for the current URL).

### When a run stops

Besides the budget (30 actions or 60 decisions per attempt, 180 seconds per call), an attempt stops as `stuck` (after trying the Vision fallback if applicable) when:

- three operations in a row since the last recovery/answer did not change the page, scrolling loops across six steps, or two alternating clicks/hovers repeat across four steps (two round trips);
- the same dropdown (`<select>`) is picked three times in a row at low confidence (`< 0.4`), or five consecutive non-form actions run at low confidence (`< 0.5`);
- the same `hover`, `scroll`, or `scroll_element` runs twice in a row with no page change;
- the needed element was missing twice in a row on a page with unseen canvases/frames;
- the policy arbiter finds no candidate above its risk-tier score floor (Tier 0 read/nav: `1.0`, Tier 1 local input: `0.8`, Tier 2 commit: `1.5`).

A `continue_work` checkpoint still unmet at the third completion claim stops with `check_failed` (or `check_inconclusive`), and held borderline commits or external links stop with `escalate`.

### Guards before an action

| Guard | What it refuses or prevents |
| --- | --- |
| Freshness | Any action when the page changed after it was observed (`StalePage`) |
| `read_only` | Non-`GET` form submits, uploads, unknown buttons outside a form (excluding explicit view pagination/filter disclosures), and unapproved visual clicks (`click_box`) — including inside fast-path rules and deterministic scanners |
| Form-readiness | Before submitting a form, checks for unused matching `values`, quoted empty body fields, or empty `required` fields in the same form and pivots directly to filling (`FILL` / `NEEDS_VALUE`) instead of submitting empty; hard-blocks numeric mismatches |
| Commit gate | Classifies actions into Tier 0 (read/nav), Tier 1 (local input), and Tier 2 (state mutations); borderline (`1.5 <= score < 2.5`) or contested Tier 2 commits run a single-shot Jev `commit_check` and escalate (`escalate`) when uncertain |
| Soft external boundary | Penalizes unrequested external-domain (`ext`) and media (`media`) links so same-site links win; if an unrequested external link still leads, runs a single-shot `external_nav_check` before leaving the site (without blocking OAuth redirects) |
| Blur check after fill | After a `fill`, blurs plain text/number/tel inputs (skipping combobox/autocomplete fields) and re-observes. The same number or date in a new format (`1000` shown as `1,000`, a phone number regrouped) counts as kept; a return to the pre-fill value or empty marks the field so the arbiter switches away from typing; a third value continues without being entered as filled (the field's candidate shows `corrected_from` / `corrected_to` so it can be filled again, with no do-not-type mark), is reported to Jev as a `correctedFills` fact (`shown` vs `typed`), and blocks a confirming press only when a host `values` entry names that number or date field. The same value corrected twice in the same field is entered as filled from the second time, so it is not retried forever |
| Arbiter vetoes | Penalizes destructive/sign-in actions not in the goal, submit buttons when the goal says not to submit, premature finalize clicks while numeric targets (`°C`, `kg`, guests, quantity, photo index) or unsubmitted searches are incomplete, and repeated no-effect actions in the same page state |
| Unified completion gate | Routes completion claims from Jev, `aux_replan`, `aux_visual_read`, and deterministic scans through `checkpoints`, and refuses read-only completion claims on mutating goals when zero mutations have executed |
| Sign-in gate | When a strict sign-in gate is detected, Jev is asked whether the goal also holds an unrelated task. If so, the run returns to `start_url` and goes on with it, without using the control that led to the sign-in again. Completion is then judged on the rest of the goal, and its detail names the page it did not sign in to. Otherwise it stops with `NEEDS_HUMAN` |

### Vision fallback

Normal steps use structured DOM observation and send no image. When the page has unseen canvases with low DOM confidence (`score < 2.2`), a visual goal with low DOM confidence (`score < 1.8`), or the run is about to stop as `stuck`, wiz-browser sends one compressed viewport JPEG to Jev Vision (`locateBox`) to locate the target (`click_box` / `fill_box`), at most twice per URL. The element at the returned `box` center is inspected via `inspectPoint` before acting, so `read_only` still holds. For visual goals, Jev Vision also verifies completion (`verifyVisualClaims`) and answers visual Yes/No questions (`askVisual` → `DoResult.visual`). When an auxiliary vision model is enabled via `aux.json` / `WIZ_BROWSER_AUX_VISION` / `aux_vision`, it can also inspect the viewport JPEG for open-ended visual reading (charts, canvas text) or name a crisp target for Jev `locateBox`. No image reaches the host LLM.

## `browser_verify`

Pass `expect`, or `playbook` (with `params`) to judge its final checkpoints. `read_whole: true` also looks at text outside the viewport. `production: true` refuses a playbook that is not `read_only`.

### Expectations

| Form | Passes when |
| --- | --- |
| `text:WORDS` | The text is on the page (supports `in:<region>\|`) |
| `no-text:WORDS` | Alias of `not:text:WORDS` (supports `in:<region>\|`) |
| `url:URL` / `url-contains:SUBSTR` | The address (or path, compared with its query when `URL` has a `?` and its fragment when it has a `#`) equals `URL`, or contains `SUBSTR` |
| `title:TITLE` / `title-contains:SUBSTR` | The title equals `TITLE`, or contains `SUBSTR` |
| `field:LABEL=VALUE` / `field:LABEL<op>N` | The field equals `VALUE`, or satisfies numeric comparison `<op>` (`=`, `!=`, `>=`, `<=`, `>`, `<`). Password fields return `INCONCLUSIVE` |
| `field-contains:LABEL=SUBSTR` | The field value contains `SUBSTR` |
| `checked:LABEL=true` | The checkbox or radio is in this state (`true` or `false`) |
| `exists:LABEL` | An observed control (enabled or disabled) matching `LABEL` exists |
| `enabled:LABEL=true` | The control is enabled (`true`) or disabled (`false`) |
| `count:ROLE<op>N` | Count of observed elements with known ARIA `ROLE` satisfies `<op>N` (CSS selectors rejected) |
| `number:LABEL<op>N` | Numeric value from a field or `LABEL: VALUE` line satisfies `<op>N` (normalizes currency, commas, full-width digits, units) |
| `not:<predicate>` | 3-value negation (`PASS` ↔ `FAIL`, `INCONCLUSIVE` unchanged; double `not:` rejected) |
| `in:<region>\|<predicate>` | Evaluates `<predicate>` within the named region (nested `in:` rejected) |
| `console-errors<op>N` | Observed `console.error` / `pageerror` count satisfies `<op>N` |
| `no-network-error` / `network-errors<op>N` | HTTP 4xx/5xx or `requestfailed` count (current origin + `allowed_domains`, `/favicon.ico` 404 excluded) |
| `network-errors-all<op>N` | Network errors across all origins including `/favicon.ico` |
| `network:SUBSTR=STATUS` | Latest matching request satisfies status code or class (`200`, `2xx`, etc.) |
| `downloaded:SUBSTR` | A completed download without error matches `SUBSTR` |
| `visual:CLAIM` | Jev Vision boolean claim check on a viewport JPEG (never for reading or listing page content) |
| `aux:CLAIM` / `aux-visual:CLAIM` | Opt-in auxiliary LLM / Vision LLM semantic check (`INCONCLUSIVE (aux_disabled)` when disabled; `deterministic: false`) |

A check that could not be judged, for example because part of the page was not seen, is `INCONCLUSIVE`, not `FAIL`. When `not_visible` occurs on a partial observation, wiz-browser automatically runs one read-only full-text observation (`read: ["text"]`) before returning `INCONCLUSIVE`. Words not found in a region longer than 12,000 characters, and controls not found on a page with more of them than one observation holds, are also `INCONCLUSIVE`.

### Result

- With `expect`: `ACCEPT`, `REJECT` (at least one `FAIL`) or `NOT CONFIRMED`.
- With `playbook`: `NO REGRESSION`, `REGRESSION` or `NOT CONFIRMED`. Each check is compared with its last result: `PASS`, `NEW FAIL`, `STILL FAILING`, `RECOVERED`, `INCONCLUSIVE`, or `CHANGED` when the playbook was edited in between. Non-deterministic checks (`aux:`, `aux-visual:`) do not trigger `REGRESSION`. Partial runs preserve unreached downstream verdicts, and an `INCONCLUSIVE` result does not replace the last `PASS` or `FAIL`.

## `browser_playbook`

| `action` | Does | Main inputs |
| --- | --- | --- |
| `list`, `get` | Shows playbooks, site profiles and remembered sites | `id`, `target_type` |
| `save` | Writes a `draft` from the session, a log, or `spec` | `id`, `target_type: "site"`, `scope`, `from_session`, `from_log`, `spec` |
| `approve` | Makes a draft `approved`, or a candidate lesson a fact | `id`, `target_type`; or `url` and `lesson` |
| `delete` | Deletes a playbook or site profile file | `id`, `target_type` |
| `record_start`, `record_stop` | Records a person's demonstration | `id`, `url`, `profile`, `save` |
| `memory` | Shows or clears site memory; adds or rejects a candidate lesson | `host`, `clear`, `url`, `lesson` |
| `runs` | Summarizes the last five runs: calls, Jev use, stops and replans | `id` or `host` |
| `run_batch` | Runs N parameter sets or a suite of approved playbooks | `id` + `items`, `playbooks`, or `site` + `kind`, `stop_on_stopped` |

`browser_inspect` and blocking `browser_playbook(action: "record")` were removed from MCP: use predicates, `DoResult.downloads`, `browser_session(action: "diagnostics")`, and `record_start`/`record_stop` instead.

See [Playbooks and site memory](playbooks.md).

## `browser_session`

| `action` | Does |
| --- | --- |
| `close` | Ends the session and its browser. `status`: `done` (default), `stopped`, `failed`, `blocked`, `budget`, `error`, `abandoned`; also `reason` and `lesson` |
| `list` | Open sessions |
| `diagnostics` | Read-only raw `console` or `network` logs for local Chromium debugging (`what`, optional `filter`) |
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

- **Full-list scan (`auto-scan`)**: Jev reads the goal, once per run and only on a page with such a list, to tell whether it asks to pick the cheapest item (with no other condition) or to collect every matching item and send the answer. The words of the goal do not matter, but a goal not to submit never starts the scan, and an empty answer is never sent. It presses only inside the row it chose, and presses or sends nothing when that row is not on the page it ended on or when a price could not be read for certain (such as `1.299,00`, `Free` or an item of more than 800 characters). It works on static tables, ARIA tables, cards, virtualized lists, infinite scroll, `Show more` / `Load more`, and `Next page` pagination (up to 15 pages). Every scroll and click runs through `observe` -> `readOnly` check -> `fresh` -> `act`.
- **How far a list was read**: `list` carries `complete`, `reasons` (why it was not read whole: `row_limit`, `page_limit`, `scroll_limit`, `time_limit`, `read_only`, `next_unresponsive`, `pager_unrecognized`, `row_unreadable`, `detail_failed`, `total_mismatch`, `read_failed`, `not_from_start`), `featured_rows` (featured rows left out) and `failed_details` (detail pages that could not be opened). `complete` is `true` only with evidence that the list ended. On a partial list nothing is chosen as the cheapest, no collected answer is sent and no best item is navigated to. A pager of an unrecognised shape, such as page numbers only, gives `pager_unrecognized`. List-to-detail drilldown states the reasons in `notes`.
- **Paginated section scan (`paginated-section`)**: Scans paginated customer reviews or order history tables (returning to page 1 after multi-page traversal) through `observe` -> `readOnly` check -> `fresh` -> `act`, running before generic `read_list` so multi-page reviews/orders are not truncated on page 1.
- **Automatic list-to-detail drilldown (`auto-drilldown`)**: On link-lists where detail pages are needed (skipping root homepages with search bars and deferring unsorted lists when sorting is needed first), visits up to 20 detail pages via read-only `GET` (same origin or `allow_domains`), writes a private TSV file in the session's temp folder, and returns `drilldown` (`file`, `columns`, `lines`, `preview`). When an auxiliary LLM is enabled via `aux.json` / `WIZ_BROWSER_AUX` / `aux`, it plans `fields` / row filter and resolves the TSV directly (answer, grounded `navigate_best`, or facts for the next step).
- **Automatic page/table extraction (`page_extract`)**: On `done` (except of a playbook), `needs_value`, `stuck` or `budget`, if page text was truncated or structured `<table>` data exists, writes full text / Markdown tables to the session's private temp folder and returns `page_extract` (plus concise `extracted` when an auxiliary LLM is enabled; disable with `WIZ_BROWSER_PAGE_EXTRACT=0`).

## Tabs

With several tabs open, Layer 3a switches automatically to a newly opened tab, and Jev can switch between existing tabs. The session remembers the tab it is on. A new tab is waited for up to 5 seconds. When a tab that never loaded blocks the connection for 30 seconds, it is closed and the connection is made once more. Tab titles are page text: treat them as data.

## Files

- **Upload**: `browser_do(files)`. The file must be inside the working directory, and names that look secret (`.env*`, `id_rsa`, `*.pem`, `*.key`, `credentials*`, `secrets.json`) are refused. Jev sees only the label, never the path.
- **Download**: `browser_do(download_dir)`. An existing name gets ` (1)`. A `remote` browser needs [`remote_tmp_dir`](browsers.md#downloads-from-a-remote-browser).
- Whether a browser from `browsers.json` can do either depends on the browser; `wiz-browser doctor --browser NAME` tries it.
