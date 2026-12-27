# Configuration

English | [日本語](configuration.ja.md)

Where wiz-browser keeps things, how sessions and sign-in work, environment variables, `doctor`, exit codes and logs.

## Where things are stored

| Scope | Path | Contents |
| --- | --- | --- |
| User | `~/.wiz-browser/` (or `WIZ_BROWSER_HOME`) | `browsers.json`, `hostless.toml`, `playbooks/`, `playbooks-state/`, `memory/`, `runs/` (logs), `state/` (open sessions, saved profiles, saved logins) |
| Project | The nearest `.wiz-browser/` from the working directory up | `browsers.json`, `hostless.toml` and `playbooks/`, shared through Git; `memory/` and `playbooks-state/` of the project, kept out of Git |

- Saved profiles, saved logins and run logs are never written to the project.
- API keys (`TYPESAFE_API_KEY`, `OPENAI_API_KEY`, and the variables `hostless.toml` names) are read from the environment only. They are never stored, and `.env` is not read.
- Run folders older than 30 days are removed when a session starts, at most once a day (`WIZ_BROWSER_RUNS_KEEP_DAYS`). Only folders named by a timestamp are touched.

## Sessions and sign-in

| Start | Signed in | Kept after close | Browsers |
| --- | --- | --- | --- |
| Default | No | Nothing | All |
| `profile: NAME` | As saved in that profile | The profile | `chrome`, `chrome:windows`, and `local` browsers that define `profile` |
| `auth: NAME` | From saved cookies and localStorage | Nothing new | All |

```text
# A saved profile: the person signs in once, then closes the window
browser_session(action: "profile_login", name: "work", url: "https://example.com/login")
browser_do(profile: "work", goal: "...", url: "https://example.com/")

# A saved login: taken from a signed-in session, usable on any browser
browser_session(action: "auth_save", name: "work")
browser_do(auth: "work", goal: "...", url: "https://example.com/")
```

- Pages viewed while signed in, and their screenshots when Vision is used, are sent to Jev (TypeSafe API). On `hostless: true` calls, non-password page excerpts and form metadata are also sent to the Helper LLM. Tell the user before using `profile` or `auth`.
- A person types credentials into the window. wiz-browser does not accept them and never reads password fields.
- `auth` starts a new session only, and not together with `profile`. A saved login is the sign-in itself: do not print, share or commit it.
- wiz-browser never connects to your everyday Chrome profile.
- Saved profiles are in `~/.wiz-browser/state/profiles/`, on Windows in `%LOCALAPPDATA%\wiz-browser\profiles\`, and for browsers from `browsers.json` in `~/.wiz-browser/state/browser-profiles/<browser>/`.

### Several sessions

Calling `browser_do` with `url` or `playbook` and without `session` opens a new session with its own unique id and returns it in `session`. Pass that id on every follow-up call (including navigating in the same session, reading, acting, verifying, inspecting, and closing); omitting `session` without starting a new session returns an error. You can also give an explicit `session` name (1–40 letters, digits, `_` or `-`). Each has its own browser, state and tab. Calls on the same session run one at a time, and a session locked by another process fails with a busy error. Sessions end with the MCP server.

## Hostless calls (`hostless.toml`)

With `hostless: true` (experimental), a stand-in LLM takes your agent's part after a stop, with the same tools: it writes missing values and the next step, reads pages, and returns the answer in `extracted`. What needs you (a saved login, a shown window, approvals, `allow_controls`) and what concerns other sessions or sites is refused. `needs_human` and `uncertain` always come back to you. Non-password page text is sent to the stand-in's service.

Without a file it uses OpenAI, `gpt-4o-mini` and `OPENAI_API_KEY`. `~/.wiz-browser/hostless.toml` and the project's `.wiz-browser/hostless.toml` change that, and the project's keys win. `[services]` is read from the user's file only, so a repository cannot send your key or your pages elsewhere.

```toml
[services.openrouter]
base_url = "https://openrouter.ai/api/v1"
api_key_env = "OPENROUTER_API_KEY"   # the variable's name, never the key

[stand_in]
service = "openrouter"
model = "openai/gpt-6-luna"
reasoning_effort = "medium"          # none, low, medium or high

[jobs]
first_step = "none"                  # host, stand-in or none
values     = "stand-in"              # host or stand-in
continue   = "stand-in"
answer     = "stand-in"
```

| Job | What the stand-in does | With `host` |
| --- | --- | --- |
| `first_step` | `stand-in`: writes the first instruction. `none` (default): your goal runs as it is | `browser_do` takes your instruction in `first_step`; `goal` stays the request |
| `values` | Fills the values of `needs_value` | `needs_value` comes back |
| `continue` | Writes the next step after `stuck`, `blocked`, `budget`, `escalate`, `read_only` and `jev_failed` | The stop comes back |
| `answer` | Checks the page after `done` and returns status and data | `done` comes back, and you read the answer |

OpenAI's own address refuses tools together with reasoning, so there the stand-in's turns run without it.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `TYPESAFE_API_KEY` | *(required for `browser_do`, `visual` mode of `browser_read`, `visual:` checks, and `doctor --vision`)* | Jev (TypeSafe API) key. Read only from the environment, never from `.env` |
| `TYPESAFE_MODEL` | `jev-1.16.0` | Model name sent to the TypeSafe API |
| `OPENAI_API_KEY` | *(for `hostless: true` calls)* | API key of the default service of [`hostless.toml`](#hostless-calls-hostlesstoml), sent to OpenAI. Never read from `.env` |
| `WIZ_BROWSER_HOME` | `~/.wiz-browser` | User data root (`playbooks/`, `playbooks-state/`, `memory/`, `runs/`, `state/`) |
| `WIZ_BROWSER_LOG` | `~/.wiz-browser/runs/<stamp>/<name>.jsonl` | Override the JSONL run log file path (default creates a timestamped folder under `runs/`) |
| `WIZ_BROWSER_RUNS_KEEP_DAYS` | `30` | New sessions remove run folders older than this many days (at most once a day; `0` keeps all) |
| `WIZ_BROWSER_ENGINE` | `auto` | Default browser name (built in or from `browsers.json`, see [Browsers](browsers.md)) |
| `WIZ_BROWSER_VIEWPORT` | `1280x720` | Viewport override `WIDTHxHEIGHT` (`200..8192`; overridden by Playbook `viewport`) |
| `WIZ_BROWSER_MEMORY` | `1` | Set `0` to disable site-memory recording and offering |
| `WIZ_BROWSER_MEMORY_USE` | `1` | Set `0` to keep recording but stop offering it (Vision landmarks) |
| `WIZ_BROWSER_MEMORY_SITE` | unset | A site id that keys the site memory of local addresses (loopback, private IP, `file://`), whatever the port. Without it, an approved site profile's id is used, else host:port. A declared id is stored user-wide; otherwise the memory is stored in the project |
| `WIZ_BROWSER_PLAN_KNOWLEDGE` | `1` | Set `0` to leave `site_knowledge` out of stop replies to the host; Jev keeps its facts |
| `WIZ_BROWSER_REVIEW` | `1` | Set `0` to leave `review` out of the close reply |
| `WIZ_BROWSER_SCREENSHOTS` | *(off)* | Set `1` (or pass `screenshots: true`) to save PNG screenshots alongside the run log (`<log>-screenshots/`, not sent to Jev) |
| `WIZ_BROWSER_HAR` | *(off)* | Set `1` (or pass `har: true`) to record a HAR beside the run log (`<log>.har`; never share/commit) |
| `WIZ_BROWSER_STARTUP_MS` | `15000` | How long to wait for the browser to start (ms) |
| `WIZ_BROWSER_HEADLESS_SHELL` | *(auto-detect)* | Explicit path to the `chrome-headless-shell` binary |

## CLI

The CLI has two commands. Everything in the browser is done through the MCP tools.

| Command | Does |
| --- | --- |
| `wiz-browser mcp` | Starts the MCP server on stdio |
| `wiz-browser doctor` | Checks Node.js, Chrome, `browsers.json`, `TYPESAFE_API_KEY`, `helper_llm`, playbooks, and the workspace |
| `wiz-browser doctor --vision` | Also sends one test image to Jev Vision |
| `wiz-browser doctor --browser NAME` | Starts that browser, tries what it can do, and stops it. No Jev call |

`--json` prints the report as JSON. `[FAIL]` means not ready, and its `fix:` line says what to do; `[WARN]` is something to know about.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | `doctor`: ready |
| `1` | `doctor`: not ready, or another error |
| `2` | Wrong arguments |

Codes `3` to `8` are used inside wiz-browser and by the research runners only. MCP replies do not carry them.

## Logs

Each session writes one JSONL file, `~/.wiz-browser/runs/<stamp>-<hex>/<name>.jsonl`, readable by you only. Typed values are not in it, only their labels and lengths.

| Event `type` | Contents |
| --- | --- |
| `run_start` | Goal, masked start URL, task, playbook, safety mode |
| `host_input` / `host_reply` | What the host sent with each `browser_do` call (`playbook`, value/parameter/file labels, `checks`, `note`, `human_done`, `restart`, `hostless`) and how the call ended (`outcome`, `detail`, `actions`). A value of 2 or more characters found in those texts is written as `{label}` |
| `page` | Region outline at start and after page changes (counts only, no text) |
| `call` | Tokens and latency per Jev or Helper LLM API call (`provider`: `"typesafe"` or `"helper"`) |
| `step` / `step_result` | Executed action, region, typed value label & `text_chars` (never value text), `decided_by`, confidence, `page_changed` |
| `into_view` / `not_visible` / `stale` / `decision_dropped` | Scroll-into-view, missing targets, stale refusals (with `changed` part names), dropped decisions |
| `zone_route` | Layer 2 Stage-1 zone routing when usable controls exceed 34 (`total_usable`, `selected`, `routed`, `top_zones`) |
| `perceive` | Layer 2 parallel perception summary (`goal_done`, `has_blocker`, `candidates`, `top_key`, `top_score`, `margin`) |
| `fast_path` | Layer 3a deterministic fast-path rule hit (`rule`, optional `outcome`) |
| `auto_scan` | Layer 3a 0-Jev list/section scan (`mode`: `lowest_price`, `collect`, `reviews`, `orders`; `rows`, `pages`, `scrolls`, `matched`) |
| `find` | Long-page search scroll (`rows`, `by`: `words` or `jev`, `target`) |
| `review_match` | Scanned reviews judged against the goal (`reviews`, `matched`, `copied`: `author`, `title` or `null`) |
| `latest_order` | Scanned order history checked for a question about the newest order (`orders`, `used`) |
| `blur_revert` | Layer 1 post-`fill` blur check detected a field value reverting (`label`, `reverted_to`) |
| `helper` | Layer 4 Helper LLM operation (`op`: `synthesize_values`, `diagnose_stall`, `replan_mid_run`, `extract_structured`; `model`, `latency_ms`, `ok`) |
| `vision_fallback` | `attempt`, `visible`, `confidence`, `found` from Jev Vision fallback |
| `vision_barred` | `attempt`, `target`: the Vision fallback landed on a control not to press again (behind a sign-in wall, or already pressed as often as the goal asks), so nothing was pressed |
| `needs_value` / `decline` / `dead_end` | Missing field value handoff, blocking-dialog decline, recovery from a dead end |
| `record_start` / `record_end` | Start and end of a recording |
| `stuck_tabs_closed` / `page_closed` | Tabs that never loaded and were closed, a page that closed itself |
| `read_only_refused` | Actions blocked by `read_only` |
| `drilldown_link` / `drilldown_link_limit` / `drilldown_fields` / `drilldown_end` | List-to-detail scan decisions and summary |
| `screenshot` / `screenshot_failed` | Only with `WIZ_BROWSER_SCREENSHOTS=1`, `screenshots: true`: PNG file in `<log>-screenshots/` and masked URL |
| `page_check` / `page_check_failed` | Document HTTP status, clipped title, bot-check markers (`cloudflare`, `recaptcha`, `hcaptcha`, etc.), visible text length |
| `jev_failed` / `error` | Jev diagnostic or runtime error |
| `run_end` | Final `status`, `reason`, `attempts`, `actions`, `decisions`, `verified` (`null` outside research wrappers) |

`har: true` writes `<log>.har` at close, with http(s) and WebSocket requests; a browser that dies leaves none for that connection. It holds cookies and contents, so never share or commit it. `screenshots: true` writes PNG files to `<log>-screenshots/`; they are not sent to Jev.
