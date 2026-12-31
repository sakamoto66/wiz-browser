# Browsers

English | [日本語](browsers.ja.md)

Which browsers wiz-browser can run on, and the specification of `browsers.json`, the file that adds more.

## Built-in browsers

| Name | Runs | Window, `[person]`, recording, `profile` | `files`, `download_dir`, `har` | `allowed_domains` |
| --- | --- | --- | --- | --- |
| `chrome` | Linux `google-chrome` | yes | yes | yes |
| `chrome:windows` | Windows `chrome.exe` from WSL ([setup](#using-windows-chrome-from-wsl)) | yes | yes | yes |
| `headless-shell` | `chrome-headless-shell` | no | yes | yes |

`auto` (the default) takes `headless-shell` when the run needs no window or profile and one is installed or defined, else `chrome`.

They are ordinary `local` definitions, in [`assets/browsers.json`](../../assets/browsers.json). `headless-shell` is Chromium without a window, at about half the memory of headless Chrome. It is looked for in `WIZ_BROWSER_HEADLESS_SHELL`, `PATH` and Playwright's cache. All of them show pages at 1280x720 unless `WIZ_BROWSER_VIEWPORT` or a playbook's `viewport` says otherwise.

## Choosing a browser

In order: `browser_do(browser)`, `WIZ_BROWSER_ENGINE`, `default` in `browsers.json`, `auto`.

## Adding a browser

```bash
npx skills add sakamoto66/wiz-browser
```

Then ask your coding agent, for example "add Lightpanda to wiz-browser". The `wiz-browser-setup` skill has [templates](../../skills/wiz-browser-setup/references/) for Lightpanda, Obscura, Kitesurf, CloakBrowser, any Docker image, a CDP address and Cloudflare Browser Run. It also switches and removes browsers and diagnoses a failing setup. You can write the file yourself as well; the rest of this page is its specification.

## Where `browsers.json` lives

| Order | Place |
| --- | --- |
| 1 | Built-in definitions (`chrome`, `chrome:windows`, `headless-shell`) |
| 2 | User: `~/.wiz-browser/browsers.json` (under `WIZ_BROWSER_HOME` when set) |
| 3 | Project: `browsers.json` in the first `.wiz-browser/` found from the working directory upwards (below the home directory, up to it; elsewhere, up to the Git root, or only the working directory outside Git) |

- Later wins. An entry replaces the earlier one of the same name whole; keys are not merged.
- Files are read on each call, so an edit needs no restart. A running session keeps the definition it started with.
- A project file is used without approval. It can run commands and send environment variables elsewhere, so review it in a cloned repository.

## Shape

```json
{
  "default": "lightpanda",
  "browsers": {
    "lightpanda": {
      "type": "local",
      "command": "lightpanda",
      "args": ["serve", "--host", "127.0.0.1", "--port", "{port}"]
    }
  }
}
```

| Key | Type | Required | Meaning |
| --- | --- | --- | --- |
| `default` | string | no | Browser used when none is named. May be `auto`. The project's wins over the user's |
| `browsers` | object | no | Name to definition |

- A name starts with a letter or digit and may contain letters, digits, `_` `.` `:` `-`. `auto` is reserved.
- Unknown keys, wrong types and empty strings are errors (items inside arrays such as `args` and objects such as `env` may be empty).

## Types

Every definition needs `type`: `local` or `remote`. A `local` one behaves differently with `ref`.

### `local` with `ref`: a built-in, changed

`chrome`, `chrome:windows` and `headless-shell` are `local` definitions shipped with wiz-browser ([`assets/browsers.json`](../../assets/browsers.json)). `ref` starts from one: the keys you write replace its keys, and your `args` and `env` are added to its own.

| Key | Type | Required | Meaning |
| --- | --- | --- | --- |
| `ref` | `chrome`, `chrome:windows` or `headless-shell` | **yes** | The built-in to start from |
| Any key of the next section | | no | Replaces that key of the built-in. `args` and `env` are added |

The entry can have any name. One named like a built-in replaces that built-in (it needs `ref` too, or it is an ordinary `local`). Saved profiles of a definition based on `chrome` are Chrome's own (`~/.wiz-browser/state/profiles`; for `chrome:windows`, `%LOCALAPPDATA%\wiz-browser\profiles`).

### `local`: a command that serves CDP (no `ref`)

wiz-browser runs the command, and a child process of the MCP server holds the connection for the session.

| Key | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `command` | string | **yes** | | What to run |
| `args` | string array | no | `[]` | Arguments |
| `env` | object of strings | no | `{}` | Environment added for the command |
| `url` | string | no | `http://127.0.0.1:{port}` | CDP address. One without `{port}` or `{id}` names a browser already running: every session connects to it and `command` is not run, except for a run with `profile` or `headed` |
| `stop` | `{command, args}` | no | | Run when the session ends, such as removing a container. `command` is required. Cut off after 30 s; failures are ignored |
| `profile` | `{args}` | no | | How it is given a saved profile's folder (`{profile}`). Without it, `profile` cannot be used |
| `headed` | `{args}` | no | | Arguments that make it show a window. Without it, `headed` cannot be used. `[]` for a browser that always shows one |
| `headless` | `{args}` | no | | Arguments added when `headed` is not asked for (they go where `{headed_args}` stands) |
| `startup_ms` | positive integer | no | `15000` | How long to wait for the start. Never shorter than `WIZ_BROWSER_STARTUP_MS` (15000 when unset) |
| `compat` | boolean | no | `false` | `true` for an engine without real input or layout |
| `dedupe_targets` | boolean | no | `false` | `true` if it repeats `Target.attachedToTarget` |
| `allowed_domains` | boolean | no | `false` | `true` only if its CDP `Fetch` pauses every document request. Without `ref`, `doctor --browser` tries it with a redirect and `window.open` |

In `command`, `args`, `url` and `stop`, `{port}` is the free port it was given, `{id}` a name unique to the session, `{data_dir}` the saved profile's folder or else a temporary folder removed when the session ends, `{width}` and `{height}` the page size, and `{height+87}` the height with 87 px of browser UI. A `command` of `{headless-shell}` is the headless shell found on this machine, and `{windows-chrome}` the `chrome.exe` of the Windows side. The command must stay in the foreground: when it exits, the session ends.

#### A browser on the Windows side (WSL)

A definition with `{windows_data_dir}` in `args` (or `profile.args`) is taken to run on the Windows side of WSL. The built-in `chrome:windows` is one.

- `{windows_data_dir}` is the saved profile's folder, or a temporary one, as Windows names it. The folders are under `%LOCALAPPDATA%\wiz-browser\`.
- `{port}` is `0`. The browser picks the port and must write it to `DevToolsActivePort` in `{windows_data_dir}` (as Chromium does), because a port bound on the WSL side cannot be used on the Windows side.
- Reaching that port needs mirrored WSL networking ([setup](#using-windows-chrome-from-wsl)). It is not checked at start: without it the start fails, and the browser may be left running on Windows.
- Uploads are given as file contents. For `download_dir`, the browser saves into a folder under `{windows_data_dir}` and wiz-browser moves each file from there. It is stopped over CDP.
- A `file:` start URL is turned into `//wsl.localhost/...`.

#### Files, downloads and HAR

Every `local` entry takes `files`, `download_dir` and `har`; there is no key to declare them. Whether it works is up to the browser: for a `local` entry without `ref`, `doctor --browser` tries all three and warns about those that fail. On a browser that cannot, an upload stops as `uncertain`, while a download is missing without an error. A HAR records only http(s) and WebSocket requests.

Uploads are given to the browser as paths. A browser in a container mounts the working directory at the same path (`-v {cwd}:{cwd}:ro`; `{cwd}` works in `command`, `args`, `url` and `stop`). The mount is there on runs that upload nothing too.

#### Saved profiles and windows

```json
{
  "type": "local",
  "command": "docker",
  "args": ["run", "--rm", "--name", "wiz-{id}", "-p", "127.0.0.1:{port}:9222", "{profile_args}", "IMAGE"],
  "profile": { "args": ["-v", "{profile}:/data"] },
  "stop": { "command": "docker", "args": ["rm", "-f", "wiz-{id}"] }
}
```

- Each run chooses. A run without `profile` does not get `profile.args`, and one without `headed` does not get `headed.args`.
- An `args` element `{profile_args}` or `{headed_args}` marks where they go; otherwise they are added at the end (for `docker run`, mark a place before the image).
- The folder is `~/.wiz-browser/state/browser-profiles/<browser>/<profile>`, separate for each browser, and kept after the run. Before stopping, the browser is asked over CDP to quit so that it writes the profile out.
- `profile_login`, `profile_list` and `profile_delete` of `browser_session` take `browser`. A person can sign in only with both `headed` and `profile`.
- Pages signed in with a saved profile are sent to Jev (TypeSafe).
- Whether anything is kept depends on the browser. Recording (`record` of `browser_playbook`) needs `headed`.

### `remote`: a browser elsewhere

Exactly **one** of `url` and `session` is required.

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `url` | string | | A CDP address that already exists |
| `headers` | object of strings | `{}` | Headers sent when connecting |
| `session` | object | | An API that makes a browser per session |
| `env` | object of strings | `{}` | Values used to expand `${VAR}` |
| `startup_ms` | positive integer | `15000` | As for `local` |
| `compat` | boolean | `false` | As for `local`. With `url` only |
| `dedupe_targets` | boolean | `false` | As for `local`. With `url` only, and not with `headers` |
| `remote_tmp_dir` | string | | A folder on the browser's machine. With it, `download_dir` can be used (see below) |

Inside `session`:

| Key | Required | Meaning |
| --- | --- | --- |
| `create.url` | **yes** | URL of the request that makes a browser |
| `create.method` | no | Default `POST` |
| `create.headers` | no | Default: the entry's `headers` |
| `create.body` | no | Sent as JSON. `${VAR}` is not expanded |
| `url_from` | **yes** | Top-level reply field with the CDP URL |
| `id_from` | no | Top-level reply field with the session id |
| `delete.url` | **yes** if `delete` is given | URL of the request that ends it; `{session_id}` is the id |
| `delete.method` | no | Default `DELETE` |
| `delete.headers` | no | Default: the entry's `headers` |

Connections to the browser the API made use the entry's `headers`. `delete` is cut off after 5 s and its failures are ignored.

`url`, and the value `url_from` names, must be `http`, `https`, `ws` or `wss`.

#### Downloads from a remote browser

A remote browser saves into `remote_tmp_dir`, and wiz-browser reads each finished file back over CDP into `download_dir`. Name a folder the browser may write and read; Cloudflare Browser Run only reads under `/tmp/browser-run-downloads`.

- A file over 100 MiB, or one that cannot be read, is reported as failed with the reason.
- The copy in `remote_tmp_dir` is not deleted: it stays until the browser or its machine is removed.
- A file name may be lost by the browser and arrive as `download`.

## `${VAR}` expansion

- `${VAR}` is the environment variable; `${VAR:-default}` falls back when it is unset. An empty value counts as unset.
- Expanded in: `env` values; `command`, `args`, `profile.args`, `headed.args`, `headless.args`, `url` and `stop` of `local`; `url`, `headers`, `remote_tmp_dir` and the `session` `url` and `headers` of `remote`.
- An entry's `env` is also used to expand the entry's other values. `env` values cannot refer to each other.
- Unset with no default fails, naming the variable (`stop` and `delete` are skipped silently).
- Expansion happens when a browser is started or reached. Session state keeps the unexpanded definition.

## What works where

| | Built in, and `ref` definitions | `local` without `ref` | `remote` |
| --- | --- | --- | --- |
| Window (`headed`), recording | yes, except `headless-shell` | with `headed` | no |
| Saved profile (`profile`) | yes, except `headless-shell` | with `profile` | no |
| `auth` | yes | yes | yes |
| `files` | yes | depends on the browser | no |
| `download_dir` | yes | depends on the browser | with `remote_tmp_dir` |
| `har` | yes | depends on the browser | depends on the browser |
| `allowed_domains` | yes | with `allowed_domains: true` | no |

## Allowed domains

`allowed_domains` in a playbook or site profile, and `allow_domains` of `browser_do`, limit which hosts the run may load pages from. `domains` does not: it is for matching only.

- An entry allows the host and its subdomains, and only the given port if it has one.
- Every document request is checked: the start page, links, redirects, new tabs and frames. List the hosts of a sign-in as well.
- Scripts, images and `fetch` are not checked. This keeps a run from wandering; it is not a firewall.
- A browser that cannot enforce it is refused at the start.

## Using Windows Chrome from WSL

Use `WIZ_BROWSER_ENGINE=chrome:windows` (or `browser_do(browser: "chrome:windows")`) to launch Windows `chrome.exe` from WSL. The default (`auto`) uses `headless-shell` or Linux `chrome`.

Windows Chrome listens for debugging on Windows `127.0.0.1`, so WSL networking must be set to mirrored:

```ini
# %USERPROFILE%\.wslconfig
[wsl2]
networkingMode=mirrored
```

Then restart WSL by running `wsl --shutdown` in PowerShell. Local file URLs are opened as `file://wsl.localhost/...`. Mirroring is not checked at start: without it the start fails, and Chrome may be left running on Windows (`wiz-browser doctor --browser chrome:windows` checks it).

## Checking a browser

```bash
wiz-browser doctor                    # file syntax and keys, unset variables, missing commands
wiz-browser doctor --browser NAME     # start it, click, try a second tab, window.open, allowed_domains if declared, upload, download and HAR, then stop it
```

`doctor --browser` makes no Jev call and needs no API key.
