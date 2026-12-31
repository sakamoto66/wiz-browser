# Configuration

English | [日本語](configuration.ja.md)

Where wiz-browser keeps things, how sessions and sign-in work, environment variables, `doctor`, exit codes and logs.

## Where things are stored

| Scope | Path | Contents |
| --- | --- | --- |
| User | `~/.wiz-browser/` (or `WIZ_BROWSER_HOME`) | `browsers.json`, `aux.json`, `playbooks/`, `playbooks-state/`, `memory/`, `runs/` (logs), `state/` (open sessions, saved profiles, saved logins) |
| Project | The nearest `.wiz-browser/` from the working directory up. [Where the search ends](browsers.md#where-browsersjson-lives) | `browsers.json` and `playbooks/`, shared through Git; `memory/` and `playbooks-state/` of the project, kept out of Git |

- Saved profiles, saved logins and run logs are never written to the project.
- The API key (`TYPESAFE_API_KEY`) is read from the environment only. It is never stored, and `.env` is not read.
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
browser_session(action: "auth_save", session: "<session id>", name: "work")
browser_do(auth: "work", goal: "...", url: "https://example.com/")
```

- Pages viewed while signed in, and their screenshots when Vision is used, are sent to Jev (TypeSafe API). Tell the user before using `profile` or `auth`.
- A person types credentials into the window. wiz-browser does not accept them and never reads password fields.
- `auth` starts a new session only, and not together with `profile`. A saved login is the sign-in itself: do not print, share or commit it.
- wiz-browser never connects to your everyday Chrome profile.
- Saved profiles are in `~/.wiz-browser/state/profiles/`, on Windows in `%LOCALAPPDATA%\wiz-browser\profiles\`, and for browsers from `browsers.json` in `~/.wiz-browser/state/browser-profiles/<browser>/`. `profile_delete` refuses a profile that an open session is running on.

### Several sessions

Calling `browser_do` with `url` or `playbook` and without `session` opens a new session with its own unique id and returns it in `session`. Pass that id on every follow-up call (including navigating in the same session, reading, acting, verifying, inspecting, and closing); omitting `session` without starting a new session returns an error. You can also give an explicit `session` name (1–40 letters, digits, `_` or `-`). Each has its own browser, state and tab. Calls on the same session run one at a time, and a session locked by another process fails with a busy error. Sessions end with the MCP server.

## Auxiliary models (`aux.json`)

Auxiliary LLM (`aux_value`, `aux_extract`, stall-only `aux_replan`, `aux_drilldown`) and auxiliary Vision (`aux_visual_read`) are off by default. Define named models in `~/.wiz-browser/aux.json` (user home only — project-level `.wiz-browser/aux.json` is ignored so repositories cannot silently enable external endpoints; the file is re-read on each call).

Selection precedence (matching `browsers.json`):

- Text aux: `browser_do(aux)` -> `WIZ_BROWSER_AUX` -> `aux.json` `default` -> off
- Vision aux: `browser_do(aux_vision)` -> `WIZ_BROWSER_AUX_VISION` -> `aux.json` `default_vision` -> off

Pass `"off"` to disable aux for a call or process even when `aux.json` sets a default. `${VAR}` and `${VAR:-default}` in `api_key`, `url`, and `headers` are expanded only at request time and never written to state or logs.

```json
{
  "default": "luna",
  "default_vision": "luna",
  "models": {
    "luna": {
      "protocol": "openai-responses",
      "model": "gpt-6-luna",
      "api_key": "${OPENAI_API_KEY}",
      "reasoning": "medium",
      "vision": true
    },
    "claude-haiku": {
      "protocol": "anthropic",
      "model": "claude-haiku-4-5",
      "api_key": "${ANTHROPIC_API_KEY}",
      "max_tokens": 4096,
      "vision": true
    },
    "gemini-flash": {
      "protocol": "google",
      "model": "gemini-2.5-flash",
      "api_key": "${GEMINI_API_KEY}",
      "vision": true
    },
    "local-qwen": {
      "protocol": "openai-chat",
      "url": "http://127.0.0.1:11434/v1/chat/completions",
      "model": "qwen2.5:14b",
      "vision": false
    }
  }
}
```

- `protocol` (required): `"openai-responses"`, `"openai-chat"`, `"anthropic"`, or `"google"`.
- `model` (required): Model id sent to the endpoint (also replaces `{model}` in a custom `google` `url`).
- `api_key`, `url`, `headers`: Optional; support `${VAR}` / `${VAR:-default}` expansion.
- `reasoning`: Optional `"low"`, `"medium"`, or `"high"`.
- `max_tokens`, `timeout_ms`: Optional positive integers (`timeout_ms` defaults to `45000`).
- `vision`: Optional boolean (default `false`). Only models with `vision: true` may be selected for `default_vision`, `WIZ_BROWSER_AUX_VISION`, or `aux_vision`.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `TYPESAFE_API_KEY` | *(required for `browser_do`, `visual:` checks, and `doctor --vision`)* | Jev (TypeSafe API) key. Read only from the environment, never from `.env` |
| `TYPESAFE_MODEL` | `jev-1.16.0` | Model name sent to the TypeSafe API |
| `WIZ_BROWSER_PAGE_EXTRACT` | `1` | Set `0` to disable automatic full-page/table file extraction (`page_extract`) on `browser_do` completion |
| `WIZ_BROWSER_AUX` | *(off)* | Default text auxiliary model name from `aux.json`, or `off` (overridden by `browser_do(aux)`) |
| `WIZ_BROWSER_AUX_VISION` | *(off)* | Default vision auxiliary model name from `aux.json` (`vision: true`), or `off` (overridden by `browser_do(aux_vision)`) |
| `WIZ_BROWSER_HOME` | `~/.wiz-browser` | User data root (`playbooks/`, `playbooks-state/`, `memory/`, `runs/`, `state/`) |
| `WIZ_BROWSER_LOG` | `~/.wiz-browser/runs/<stamp>-<hex>/<name>.jsonl` | Override the JSONL run log file path (default creates a timestamped folder under `runs/`) |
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
| `wiz-browser doctor` | Checks Node.js, Chrome, `browsers.json`, `aux.json`, `TYPESAFE_API_KEY`, playbooks, and the workspace |
| `wiz-browser doctor --vision` | Also sends one test image to Jev Vision |
| `wiz-browser doctor --browser NAME` | Starts that browser, tries what it can do, and stops it. No Jev call |
| `wiz-browser doctor --aux NAME` | Validates that model in `aux.json` and sends a minimal live probe |

`--json` prints the report as JSON. `[FAIL]` means not ready, and its `fix:` line says what to do; `[WARN]` is something to know about.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | `doctor`: ready |
| `1` | `doctor`: not ready, or another error |
| `2` | Wrong arguments |

Codes `4` to `8` are used inside wiz-browser and by the research runners only. MCP replies do not carry them.

## Logs

Each session writes one JSONL file, `~/.wiz-browser/runs/<stamp>-<hex>/<name>.jsonl`, readable by you only. Typed values are not in it, only their labels and lengths. The log of a recording (`record_start`) is the exception: it keeps what the person typed, except in secret fields such as passwords.

| Event `type` | Contents |
| --- | --- |
| `run_start` | Goal, masked start URL, task, playbook, safety mode |
| `host_input` / `host_reply` | What the host sent with each `browser_do` call (`url` when the call opened a page, `playbook`, value/parameter/file labels, `checkpoints`, `allow_controls`, `note`, `human_done`, `restart`) and how the call ended (`outcome`, `detail`, `actions`). A value of 2 or more characters found in those texts is written as `{label}` |
| `page` | Region outline at start and after page changes (counts only, no text) |
| `call` | Tokens and latency per Jev call (`provider`: `"typesafe"`) |
| `step` / `step_result` | Executed action, region, typed value label & `text_chars` (never value text), `decided_by`, confidence, `page_changed` |
| `into_view` / `not_visible` / `stale` / `decision_dropped` | Scroll-into-view, missing targets, stale refusals (with `changed` part names), dropped decisions |
| `zone_route` | Layer 2 Stage-1 zone routing when usable controls exceed 34 (`total_usable`, `selected`, `routed`, `top_zones`) |
| `perceive` | Layer 2 parallel perception summary (`goal_done`, `has_blocker`, `candidates`, `top_key`, `top_score`, `margin`) |
| `fast_path` | Layer 3a deterministic fast-path rule hit (`rule`, optional `outcome`) |
| `auto_scan` | Layer 3a 0-Jev list/section scan (`mode`: `lowest_price`, `collect`, `reviews`, `orders`; `rows`, `pages`, `scrolls`, `matched`) |
| `find` | Long-page search scroll (`rows`, `by`: `words` or `jev`, `target`) |
| `blur_revert` | Layer 1 post-`fill` blur check detected a field value reverting (`label`, `reverted_to`) |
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
