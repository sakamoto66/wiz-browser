# Moving from 1.0 to 2.0

English | [日本語](migration-v2.ja.md)

2.0 removes the browser commands of the CLI, the browser-specific engines and every compatibility path. Nothing is converted automatically.

## In short

1. Close open sessions before you update. Sessions saved by 1.0 with ordered steps are not converted. If you forget one, using it tells you to close it.
2. If you used a browser other than Chrome, define it in [`browsers.json`](../reference/browsers.md).
3. If scripts call `wiz-browser do`, `read` and so on, have your coding agent use the MCP tools instead.
4. Rename old environment variables and folders as below.
5. Run `wiz-browser doctor`. Old environment variables or folders that are left show up in a `legacy` `[WARN]` line.

Playbooks, site profiles, saved Chrome profiles, saved logins and site memory under `~/.wiz-browser/` stay as they are.

## Commands

| 1.0 | 2.0 |
| --- | --- |
| `wiz-browser do`, `read`, `act`, `verify`, `inspect`, `playbook`, `session` | The MCP tools `browser_do`, `browser_verify`, `browser_playbook` and `browser_session`. `browser_read`, `browser_act` and `browser_inspect` are gone: `browser_do` reads and acts, and `browser_session(action: "diagnostics")` shows console and network logs. The CLI has `mcp` and `doctor` |
| `playbook run --input rows.csv` | `browser_playbook(action: "run_batch", id, items)`, one item per row |
| `doctor --engine NAME` | `doctor --browser NAME` |

## `browser_do` and the other tools

| 1.0 | 2.0 |
| --- | --- |
| `items`, `item_edits` | Gone, and so are `checklist` and `checklist_edits` of early 2.x. Use `goal`, `values` and `checkpoints` |
| `mode: "explore"`, `browser_inspect(what: "findings")` | Gone. `allow_domains` remains |
| `browser_playbook(action: "migrate")` | Gone. 0.x `services/` folders are no longer detected; migrate them with a 1.0 version first |
| Browser by `WIZ_BROWSER_ENGINE` only | Also `browser_do(browser: NAME)` |

## Browsers

Only `chrome`, `chrome:windows` and `headless-shell` are built in. `WIZ_BROWSER_ENGINE` takes a browser name, so an entry can keep the old name.

| 1.0 | 2.0 |
| --- | --- |
| `lightpanda`, `obscura`, `cloudflare:chrome`, `cloudflare:kitesurf`, `docker:cloakbrowser`, `docker:kitesurf`, `docker` | An entry in `browsers.json`, from the templates of the `wiz-browser-setup` skill |
| `WIZ_BROWSER_OBSCURA`, `WIZ_BROWSER_OBSCURA_ALLOW_PRIVATE` | The entry's `command` and `args` |
| `WIZ_BROWSER_*_IMAGE`, `WIZ_BROWSER_*_ARGS`, `WIZ_BROWSER_DOCKER_PORT`, `_CMD`, `_CDP_PATH` | The entry's `args` and `url` |
| `WIZ_BROWSER_*_URL`, `WIZ_BROWSER_CDP_URL` | A `remote` entry with `url` |
| Waiting for a free CloakBrowser license seat | Gone |

Changes you may notice with Chrome:

- A HAR is recorded on any browser now. It has http(s) and WebSocket requests only, and a browser that dies leaves none for that connection.
- `chrome:windows` no longer reports missing mirrored networking at the start. The start just fails; `doctor --browser chrome:windows` checks it.

## Environment variables and folders

| 1.0 | 2.0 |
| --- | --- |
| `WEBHAND_*` | `WIZ_BROWSER_*` |
| `~/.webhand/`, `.webhand/` | Move them to `~/.wiz-browser/` and `.wiz-browser/` yourself |
| `WIZ_BROWSER_KNOWLEDGE`, `WIZ_BROWSER_KNOWLEDGE_USE` | `WIZ_BROWSER_MEMORY`, `WIZ_BROWSER_MEMORY_USE` |
| `knowledge/` | `memory/` |

## Skills

`wiz-browser-add-browser`, if you installed it before the release, is now `wiz-browser-setup`. `wiz-browser-site` is new. Install both with `npx skills add sakamoto66/wiz-browser`.
