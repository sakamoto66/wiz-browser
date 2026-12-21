# Usage guide

English | [日本語](usage.ja.md)

How to get browser work done through your coding agent (Claude Code, Antigravity, Codex CLI, OpenCode, Pi, or any MCP client). To install wiz-browser, see the [README](../../README.md#quick-start). For every input and reply, see the [tools reference](../reference/tools.md).

## Check the setup

```bash
npx -y wiz-browser@latest doctor
npx -y wiz-browser@latest doctor --vision   # optional: also test Jev Vision
```

If a line says `[FAIL]`, follow its `fix:` line first.

## Delegate a task

Ask in your own words:

```text
On HOTEL PLANISPHERE, book 2 nights for 2 people from the first Saturday of next month
```

1. **The page opens first.** Your agent calls `browser_do` with the goal and the address. wiz-browser opens the page and returns its fields, so the plan is made from the real page.
2. **Your agent writes a checklist.** Each item says what must become true and how that can be seen, without an order or click-by-click steps. It asks you for missing values, and confirms before booking, buying, sending or deleting.
3. **Jev does the steps.** It picks each operation among the elements on the page and the values it was given, until every item is done.
4. **Your agent checks the result** on the page and closes the session.

If it stops on the way, your agent changes the checklist or the values and continues from the same page. If a sign-in, a code or a CAPTCHA comes up, you do it yourself in the browser window.

### Tips

- Say where to stop: "until the confirmation page, do not press Book".
- Ask for "read only" when nothing may change. Form submits, uploads and loose buttons are then refused.
- Name the hosts it may visit when it must not leave the site (`allow_domains`).

## Read and extract

| You want | Your agent uses |
| --- | --- |
| A table or list as a file | `browser_read(mode: "extract", kind: "table", format: "csv", out: "plans.csv")` |
| Details of every matching row | `browser_read(mode: "drilldown", match: "in stock", fields: ["price", "delivery"])` |
| The cheapest of a long list | A `compare` item in the checklist |
| Every matching entry of a long list | A `collect` item in the checklist |
| What a chart or canvas shows | `browser_read(mode: "visual", question: "Is the trend upward?", choices: ["yes", "no"])` |

`extract` copies values from the page by code, so nothing is retyped by a model. Check that it says `COMPLETE`. `PARTIAL` means that something is missing.

## Check a page

```text
browser_verify(checks: ["text:Booking confirmed", "field:Guests=2", "visual:A green check mark is shown"])
```

`done` from `browser_do` is a claim. Use `browser_verify` when the result matters. `INCONCLUSIVE` means that it could not be judged, not that it is wrong; `read_whole: true` often settles it.

## Reuse what worked

After a run, your agent can propose to keep the procedure and the facts about the site. You approve them, and you commit them if the project should share them.

```text
browser_playbook(action: "save", id: "myservice/search", from_session: true)
browser_do(playbook: "myservice/search", params: { q: "hello" }, allow_draft: true)
browser_playbook(action: "approve", id: "myservice/search")
```

You can also show the procedure in a browser window and have it recorded (`record_start`, `record_stop`). With approved checks, `browser_verify(playbook)` tells you what newly broke since the last run. See [Playbooks and site memory](../reference/playbooks.md).

```bash
npx skills add sakamoto66/wiz-browser   # skills: wiz-browser-site (teach and maintain), wiz-browser-setup (browsers)
```

## Choose how to sign in

| Situation | Use |
| --- | --- |
| Public site, or a clean start | Nothing: a throwaway profile |
| A service you use daily | `profile`: sign in once with `browser_session(action: "profile_login")` |
| Runs without a window | `auth`: save the login of a signed-in session with `auth_save` |

> Pages you view while signed in, and their screenshots when Vision is used, are sent to Jev (TypeSafe API).

See [Sessions and sign-in](../reference/configuration.md#sessions-and-sign-in).

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| `TYPESAFE_API_KEY` is not set | Export it in your shell profile and restart the coding agent. `.env` is not read |
| `stuck` | Change the checklist, add a `note`, or make one step with `browser_act(resume: true)` |
| `needs_value` although a value was given | Use the field's label on the page as the key |
| `uncertain` | Do not run it again. Look at the page or the service, close as `abandoned`, and decide yourself |
| A draft playbook is refused | Try it with `allow_draft: true`, then approve it |
| A playbook is not applied | Look at `broken_files` in the reply, or run `wiz-browser doctor` |
| Navigation is refused | Add the host, and the hosts of the sign-in, to `allowed_domains` or `allow_domains` |
| Windows Chrome does not start from WSL | Turn on [mirrored networking](../reference/browsers.md#using-windows-chrome-from-wsl) |
| Google sign-in or another service refuses the automated browser | [Remove the mark from the browser](site-testing.md#remove-the-mark-from-the-browser) |
| A browser from `browsers.json` does not work | `wiz-browser doctor --browser NAME` |
