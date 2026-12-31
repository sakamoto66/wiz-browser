# browsers.json

```json
{ "default": "NAME", "browsers": { "NAME": { "type": "local", "command": "..." } } }
```

A project entry replaces the user's entry of the same name whole. An entry named like a built-in (`chrome`, `chrome:windows`, `headless-shell`) replaces it. Unknown keys are errors.

`${VAR}` and `${VAR:-default}` are filled from the environment plus the entry's `env`, when the browser is started or reached.

## `local` with `ref`: a built-in, changed

`ref` is `chrome`, `chrome:windows` or `headless-shell`, the built-in to start from. The keys you write replace the built-in's, all optional; `args` and `env` are added to its own. The entry can have any name; one that changes a built-in in place needs `ref` too.

```json
{ "type": "local", "ref": "chrome", "command": "chromium", "args": ["--lang=ja"] }
```

## `local`: a command that serves CDP

| Key | Meaning |
| --- | --- |
| `command`, `args`, `env` | What to run. `{port}` is the port to serve on, `{id}` a name unique to the session, `{data_dir}` the saved profile's folder or a temporary one removed with the session, `{width}` / `{height}` / `{height+87}` the page or window size. `{windows_data_dir}` in `args` marks a Chromium browser on the Windows side of WSL: it is that folder as a Windows path, `{port}` is then `0` (the browser picks it), and mirrored networking is required |
| `url` | CDP address, default `http://127.0.0.1:{port}`. Without `{port}` or `{id}` it names a browser already running, and `command` is not run (except with `profile` or `headed`) |
| `stop` | `{command, args}` run when the session ends, such as removing a container |
| `profile` | `{args}` passing a saved profile's folder `{profile}`, such as `["--user-data-dir={profile}"]`. Used only when the run asks for `profile` |
| `headed` | `{args}` that make it show a window. Used only when the run asks for `headed`. A person can sign in to a profile only with both |
| `headless` | `{args}` added when the run does not ask for `headed` |
| `startup_ms` | Longer wait for a slow start (image pull, first download) |
| `compat` | `true` for an engine without real input or layout |
| `dedupe_targets` | `true` if it repeats `Target.attachedToTarget` |
| `allowed_domains` | `true` only if its CDP `Fetch` pauses every document request, redirects included. `doctor --browser` checks it |

`profile.args` and `headed.args` go where an `args` element `{profile_args}` or `{headed_args}` stands, else at the end. Add `profile` and `headed` only when the browser documents such options.

`files`, `download_dir` and `har` need no key. Uploads reach the browser as paths, so a container mounts the working directory at the same path (`-v {cwd}:{cwd}:ro`).

A Docker image (keep it in the foreground, bind to `127.0.0.1`, and remove it in `stop`):

```json
{
  "type": "local",
  "command": "docker",
  "args": ["run", "--rm", "--name", "wiz-{id}", "-p", "127.0.0.1:{port}:9222", "IMAGE"],
  "stop": { "command": "docker", "args": ["rm", "-f", "wiz-{id}"] },
  "startup_ms": 60000
}
```

## `remote`: a browser elsewhere

Either `url` (with optional `headers`), for a CDP address that already exists, including a running container:

```json
{ "type": "remote", "url": "${CDP_URL}", "headers": { "Authorization": "Bearer ${CDP_TOKEN}" } }
```

Or `session`, for an API that makes a browser per session: `create` (`url`, `method` default `POST`, `headers`, `body`), `url_from` (reply field with the CDP URL), `id_from` (reply field with the session id), `delete` (`url` with `{session_id}`, `method` default `DELETE`, `headers`). `create` and `delete` send the entry's `headers` unless they set their own. See `cloudflare.md`.

`remote_tmp_dir`: a folder on the browser's machine that it can write and read. With it, `download_dir` works: finished files are read back over CDP (100 MiB at most; the remote copy is not deleted).

`compat` and `dedupe_targets` (not with `headers`) need `url`. `startup_ms` works with `url` and `session`.
