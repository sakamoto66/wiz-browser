# Playbooks and site memory

English | [日本語](playbooks.ja.md)

What wiz-browser keeps about a site between runs, and who sees it.

## Overview

| What | Where it comes from | Used for |
| --- | --- | --- |
| Site profile (`<site>/_site.toml`) | Written as a draft, approved by the user | Facts, login page, pages and hosts shared by everything on the site |
| Playbook (`<site>/<name>.toml`) | Distilled from a session, a log or a recording, or written by hand; approved by the user | One procedure, with its parameters and checks |
| Site memory (`memory/*.json`) | Recorded automatically | Vision uses the remembered positions; the rest is for you to read |

Only approved facts and playbooks take part in normal runs. Nothing recorded automatically is offered to Jev or to the host as advice; the one exception is the position of a control, when Vision looks for it.

```mermaid
flowchart LR
  SRC["Session, run log<br/>or recording"] -->|"save"| D["draft"]
  H["Lesson from the host"] --> C["candidate"]
  D -->|"trial, then the user approves"| A["approved<br/>facts and steps"]
  C -->|"the user approves"| A
  A -->|"facts and steps (notes)"| JEV["Jev"]
  A -->|"facts (site_knowledge on stop)"| HOST["Host agent"]
```

## Where the files live

| Scope | Folder | Use |
| --- | --- | --- |
| Project | The nearest `.wiz-browser/playbooks/` from the working directory up | Shared through Git. Wins over a user file with the same id |
| User | `~/.wiz-browser/playbooks/` | Personal |

- `browser_playbook(action: "save")` writes to the project unless `scope: "user"` is given.
- A playbook or profile for a local page (`file://`, a relative path, loopback, a private IP or `.localhost`) can be saved in the project only.
- Do not write secrets or personal data. Make them `params`.
- Starter files are in [`examples/playbooks/`](../../examples/playbooks/).

## Site profile file

```toml
# .wiz-browser/playbooks/hotel-planisphere/_site.toml
site = "hotel-planisphere"
title = "Hotel Planisphere"
status = "draft" # "draft" | "approved"
domains = ["hotel-example-site.takeyaqa.dev"]
base_url = "https://hotel-example-site.takeyaqa.dev/ja/"
facts = ["Check-in date takes YYYY/MM/DD"]

[login]
required = false
url = "https://hotel-example-site.takeyaqa.dev/ja/login.html"

[[pages]]
url = "https://hotel-example-site.takeyaqa.dev/ja/plans.html"
purpose = "Plan list"
```

| Key | Meaning |
| --- | --- |
| `site` | The id, the same as the folder: letters, digits, `-`, `_` |
| `title`, `description` | What the site is |
| `status` | `draft` or `approved` |
| `domains` | Hosts for automatic matching. They restrict nothing |
| `allowed_domains` | Hosts the run may load pages from. Optional, and enforced; see [Allowed domains](browsers.md#allowed-domains) |
| `base_url` | The site's address |
| `facts` | What is true of the site, one sentence each. Offered to Jev and the host |
| `viewport` | Page size, such as `"1280x720"` |
| `[login]` | `required` and `url` |
| `[[pages]]` | `url` and `purpose` of the main pages |

## Playbook file

```toml
# .wiz-browser/playbooks/hotel-planisphere/reserve.toml
id = "hotel-planisphere/reserve"
title = "Reserve a room on Hotel Planisphere"
status = "draft" # "draft" | "approved"
domains = ["hotel-example-site.takeyaqa.dev"]
# allowed_domains = ["hotel-example-site.takeyaqa.dev"] # optional strict boundary
start_url = "https://hotel-example-site.takeyaqa.dev/ja/plans.html"
mode = "normal" # "normal" | "read_only"
# viewport = "1280x720" # optional per-playbook viewport override
# focus = ["main"]
# skip = ["header"]
facts = [
  "Check-in date takes YYYY/MM/DD",
]
steps = [
  "Open the selected plan and switch to the new tab",
  "Fill check-in={checkin}, nights={nights}",
  { what = "Checkpoint: the booking is complete", action = "checkpoint", expect = ["text:予約を完了しました"] },
]

[params]
checkin = "Check-in date (YYYY/MM/DD)"
nights = "Number of nights"
```

| Key | Meaning |
| --- | --- |
| `id` | `<site>/<name>`, the same as the path |
| `title` | Also the goal, when `browser_do` is given none |
| `kind` | `workflow` (default, routine tasks) or `e2e` (UI tests with regression tracking) |
| `status`, `domains`, `allowed_domains`, `viewport`, `facts` | As in a site profile (site profiles also support `focus` and `skip`) |
| `start_url` | Where it starts. A relative path is resolved from the folder that holds `.wiz-browser/` |
| `mode` | `normal` or `read_only` |
| `steps` / `[[steps]]` | Ordered steps: plain strings (`[person] ` always pauses with `needs_human`) or structured tables (`id`, `what`, `actor`, `action`, `target`, `role`, `within`, `value`). A check step is `action = "checkpoint"`: its conditions in `expect`, what to do when unmet in `on_fail` (`stop`, `continue_work`, `human`, `warn`) and the message in `reason`. `on_fail` defaults to `stop`, but to `continue_work` for the final conditions of a `workflow` that has a plain-string step or no other step. `continue_work` becomes `stop` once a commit button was pressed, and `e2e` refuses it. Unique `action` + `target` matches run via Layer 3 Fast-Path (0 Jev calls) and fall back to Layer 2 Jev when UI drifts, unless `fallback` is `none` |
| `expect` | A checkpoint's conditions: [expectations](tools.md#expectations) or `visual:...`. The trailing `checkpoint` steps are the playbook's final conditions, judged when `browser_do(playbook)` completes, with regression tracking (`e2e` tracks mid-run ones too). A trailing step with `id`, `when`, `on_inconclusive`, `wait_ms` or `next` runs in step order instead |
| `fallback` | What happens when a step's `target` matches no single control: `jev` (default of `workflow`: Jev takes the step over) or `none` (default of `e2e`: the run ends `check_failed`) |
| `no_checkpoint_reason` | Why a `workflow` playbook has no final checkpoint. Needed to approve one; its `done` runs report `unconfirmed` and keep the page text |
| `[output]` | Optional fields/table to include in the Compact Receipt on clean completion |
| `focus`, `skip` | Regions to read first, and regions to leave out of the page text (their operations are not offered either) |
| `[params]` | Each parameter and what it is. `{name}` in `start_url`, `title`, `steps` and `expect` is replaced |

## Matching

When `browser_do` opens a session without `playbook`:

- Approved **site profiles** for the start page's host (or local file) automatically supply `facts`, `allowed_domains`, `viewport`, `focus`, and `skip`.
- Approved playbooks are **never auto-executed** without being requested (preventing unintended runs); when one matches the URL and goal, its id is returned in `suggested_playbook`.
- Calling `browser_do(playbook: "<id>", params: ..., close: true)` runs structured `[[steps]]` through Layer 3 Fast-Path + Layer 2 Jev fallback, pauses deterministically on `[person]` / `actor = "human"`, judges the checkpoints + regression tracking, and returns a **Compact Receipt** (omitting bulky page `text`) in 1 call.
- For bulk runs or E2E suites, use `browser_playbook(action: "run_batch", ...)` (`id` + `items`, explicit `playbooks`, or `site` E2E suite) to finish N runs in 1 host turn.
- Drafts never match and cannot run in `run_batch`. Try one with `browser_do(playbook, allow_draft: true)` to get `trial_diagnostics` (per-step Fast-Path / Jev fallback traces and `skip` candidates).

Facts are refreshed for the current page whenever a run stops (`site_knowledge`), so facts of a sign-in or payment host are added on the way. `allowed_domains` and `read_only` stay as they were at the start.

A file with broken TOML, an invalid value (such as `wait_ms = 20000`, a misspelt `mode` or a malformed `viewport`), or an `id` or `site` that differs from its path is left out, `allowed_domains` included, and the run goes on. It is named with the reason in `broken_files` of the reply, in `browser_playbook(action: "list")`, and by `wiz-browser doctor`.

## Teaching a playbook

1. **Gather** one source:
   - the open session: `browser_playbook(action: "save", id, from_session: true)`
   - a run or recording log, also of a failed run: `save` with `from_log`
   - a demonstration: `record_start` with `id` and `url`, the person operates the window, then `record_stop`. It saves a draft
2. **Review the draft.** Typed values become `params`; what could not be recorded becomes a `[person]` step.
3. **Try it** with `browser_do(playbook, params, allow_draft: true)` and check the result.
4. **Approve it** with `browser_playbook(action: "approve", id)`, only after the user agreed. A playbook must end with a `checkpoint` step to be approved. A `workflow` whose completion cannot be checked may give `no_checkpoint_reason` instead; `e2e` may not.

The MCP prompt `teach_playbook` and the `wiz-browser-site` skill (`npx skills add sakamoto66/wiz-browser`) walk an agent through this.

## Regression checks

`browser_do(playbook)` and `browser_verify(playbook)` compare each check with its last result and store the new one. A `browser_verify(playbook)` right after a run is therefore compared with that run: a check the run reported as `NEW FAIL` is `STILL FAILING` there, with `NO REGRESSION` as the result. Read `regression` in the reply of the run. A user playbook's results are in `~/.wiz-browser/playbooks-state/`, a project playbook's in the project's `.wiz-browser/playbooks-state/`, kept out of Git. See [`browser_verify`](tools.md#browser_verify) for the results.

## Candidate lessons

A lesson is one sentence about a site, such as "The date field takes YYYY/MM/DD", passed as `lesson` to `browser_do`, to the close, or to `browser_playbook(action: "memory", url, lesson)`.

- It is kept as a candidate and offered to nobody.
- The user decides: `browser_playbook(action: "approve", url, lesson)` adds it to the facts of the site's approved profile and creates the profile if there is none. If the profile is still a draft, approve that first.
- `browser_playbook(action: "memory", clear: true, url, lesson)` rejects it.
- Up to 140 characters, 15 per kind of page. Anything that looks like an address, a URL or a long number is not kept.

A wrong fact does harm, because nothing on the page may contradict it. Approve only what you know to be true.

## Review after a run

The reply to a close has `review`: the steps taken, and after a failure also the steps of an approved playbook or of an earlier successful run on the same site. The host uses it to propose a playbook, facts or a lesson. wiz-browser writes nothing by itself: you approve, and you commit. `WIZ_BROWSER_REVIEW=0` leaves it out.

## Site memory

For each kind of page (in the path, numbers become `:n`, plain lowercase words and versions such as `v2` stay, a part holding a known value or secret is not kept as written, everything else becomes `:x`, query values are dropped):

| Kept | Limit | Used by |
| --- | --- | --- |
| Operations: what was clicked, selected or hovered, how often the page changed, where it led | 30 per page, 200 pages per site | Nobody; shown by `browser_playbook(action: "memory", host)` |
| Positions of controls Vision found | 15 per page | Vision, when it looks for a control |
| Candidate lessons | 15 per page | Nobody until approved |

- Typed text, field values, and labels inside list rows or cards are never recorded.
- The file is `~/.wiz-browser/memory/<host>.json`. A local page opened inside a project is remembered in that project's `.wiz-browser/memory/`, kept out of Git.
- A local page is keyed by `WIZ_BROWSER_MEMORY_SITE` if set (then stored for the user), else by its approved site profile, else by host and port.
- `WIZ_BROWSER_MEMORY=0` turns memory off. `WIZ_BROWSER_MEMORY_USE=0` keeps recording but does not offer the positions.
- `browser_playbook(action: "memory", clear: true, host)` forgets one site; without `host`, every site.
