---
name: wiz-browser-setup
description: Set up the browsers wiz-browser runs on and find out why its setup fails - add, switch, change or remove a browsers.json entry, and diagnose with `wiz-browser doctor`. Use when asked to add or switch to a browser such as Lightpanda, Obscura, CloakBrowser, Kitesurf, a Docker image, Cloudflare Browser Run, a remote CDP address, another Chrome build or the Windows Chrome on WSL, to remove one, or when wiz-browser or its browser does not start or lacks a feature. Not for teaching or fixing sites and playbooks (wiz-browser-site).
---

# Set up wiz-browser

wiz-browser has Chrome, Windows Chrome and the headless shell built in. Every other browser is an entry in `browsers.json`, shaped like an MCP server list. Without a global install, use `npx -y wiz-browser@latest` for `wiz-browser`.

## Add

1. Pick the entry. Read the matching file under `references/`; for anything else, use `references/fields.md`.
2. Ask where it goes, unless the user already said:
   - `./.wiz-browser/browsers.json`: this project, usually committed to Git.
   - `~/.wiz-browser/browsers.json`: this user, all projects.
3. Merge the entry into the file's `browsers` object, keeping the other entries. Set `default` only if the user wants every run on it.
4. Write secrets as `${VAR}` and tell the user which environment variables to set in their shell. Do not put a key or token in the file.
5. Check it (below). On a failure, fix the entry from the step that failed and run it again.

## Switch

The browser is chosen by `browser_do(browser: "NAME")`, then `WIZ_BROWSER_ENGINE`, then `default` in `browsers.json` (project over user), then `auto`. For one run pass `browser`; for every run set `default`. If a change of `default` has no effect, look for `WIZ_BROWSER_ENGINE` in the shell and in the MCP server's configuration.

## Change or remove

- Edit or delete only that entry. Show what you will remove and confirm first; a project file is shared with everyone who pulls it.
- Removing an entry: also remove or change a `default` that names it.
- Saved profiles stay in `~/.wiz-browser/state/browser-profiles/<name>/` (Windows-side ones under `%LOCALAPPDATA%\wiz-browser\`). They hold sign-ins: delete them only when the user asks.

## Check and diagnose

Run `wiz-browser doctor` for the environment, then `wiz-browser doctor --browser NAME` for one browser. Each failing or warning line has the reason, often with a `fix:`. `READY (N warnings)` means it runs but something does not work; say which.

`--browser` starts the browser, clicks on a blank page, tries a second tab and `window.open`, and stops it, with no Jev call. For a `local` entry without `ref` it also tries `upload files`, `download files`, `har` and, when declared, `allowed_domains`: on FAIL remove `allowed_domains`; on WARN tell the user it is not verified. For a remote browser it connects to the service, so say that first; with `remote_tmp_dir` it also tries `download files`.

Report each line that is not OK, what stops working, and what you propose. A `broken_playbooks` line is for wiz-browser-site.

## What to tell the user

- A project `browsers.json` is used without any approval: whoever can change it can run commands on their machine and send environment variables elsewhere. Review it in a cloned repository before using wiz-browser there.
- With a remote browser, opened pages and `auth` logins are sent to that service.

## Gotchas

- A project entry replaces the user's entry of the same name whole; keys are not merged.
- `doctor` run in a shell does not see environment variables set only in the MCP server's configuration.
- On a browser that cannot download or record a HAR, a run raises no error: the file is just missing.
- `local` (without `ref`) and `remote` browsers have no window and no saved profile (a `local` entry has them only with `headed` and `profile`). Recording needs a `local` entry with `headed`. A `remote` browser takes no file upload, and downloads only with `remote_tmp_dir` (`references/fields.md`); HAR and `auth` work.
- The Windows Chrome needs mirrored WSL networking. A start does not check it; `doctor --browser chrome:windows` does.
