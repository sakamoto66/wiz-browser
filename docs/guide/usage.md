# Usage guide

English | [日本語](usage.ja.md)

How to get browser work done through your coding agent (Claude Code, Antigravity, Codex CLI, OpenCode, Pi, or any MCP client). To install wiz-browser, see the [README](../../README.md#quick-start).

You do not need to learn tool names or how to call them. Ask in your own words, as in the examples on this page, and your agent picks the right tool. What your agent calls inside is in the [tools reference](../reference/tools.md).

## Check the setup

Run in a terminal:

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

1. **Your agent starts in 1 call.** Your agent sends the goal, the address, any known values, and optional page checks to wiz-browser. It confirms with you before booking, buying, sending or deleting.
2. **wiz-browser works through the task.** Deterministic pre-facts, fast-paths, and list/section scans handle structured work without extra LLM calls, while Jev selects each remaining operation among observed elements on the page.
3. **Your agent takes over, or a stand-in does.** By default wiz-browser pauses and asks your agent. With `hostless: true` (experimental), a stand-in LLM does your agent's part with the same tools: it fills missing non-password values, decides the next step and returns the answer. [`hostless.toml`](../reference/configuration.md#hostless-calls-hostlesstoml) chooses the model and which of these it does.
4. **Your agent checks the result** on the page and closes the session.

If it stops on the way, your agent supplies the missing values or a short hint (`note`) and continues from the same page. If a sign-in, a code or a CAPTCHA comes up, you do it yourself in the browser window.

### Tips

- Say where to stop: "until the confirmation page, do not press Book".
- Ask for "read only" when nothing may change. Form submits, uploads and loose buttons are then refused.
- Name the hosts it may visit when it must not leave the site.

## Collect information from pages

| What you want | How to ask |
| --- | --- |
| Save a table or list to a file | "Save this price table to plans.csv" |
| Collect details for every matching row | "Open every in-stock item and collect its price and delivery date" |
| Pick one from a long list | "Look through the whole list and pick the cheapest one" |
| Collect every match from a long list | "Look through the whole list and list every item with free shipping" |
| Understand a chart or drawing | "Tell me whether this chart is trending up" |

Values from tables and lists are copied by code, not retyped by a model, so they have no typos. When your agent reports that part could not be read, ask which part is missing and ask again with a narrower range.

## Check the result on the page

"Done" from your agent is a claim. When the result matters, such as a booking or a submission, ask for a check on the page:

```text
Check that the done page says "Your booking is complete" and that the party size is 2
```

If the reply says it could not decide, that does not mean the result is wrong. Ask for a check of the whole page, including the parts off screen.

## Reuse what worked

When a task is finished, your agent offers to keep the steps (a playbook) or facts about the site. You can also ask yourself:

```text
Keep these steps
```

1. Your agent saves them as a draft and tries them once.
2. If the result is good, you say "approve it". Until then, they are not used for normal work.
3. The next time you ask for the same task, the approved steps are used. To share them in a project, you commit the file in `.wiz-browser/playbooks/`.

You can also teach by showing the steps in the browser window:

```text
I will show you how this site works. Record it and turn it into steps
```

Add checks to the steps and approve them, and "check that the saved steps still work" shows what newly broke since the last time. See [Playbooks and site memory](../reference/playbooks.md).

The skills for teaching and maintaining are installed in a terminal:

```bash
npx skills add sakamoto66/wiz-browser   # wiz-browser-site (teach, maintain) and wiz-browser-setup (browser settings)
```

## Choose how to sign in

| Situation | How to ask |
| --- | --- |
| Public site, or a clean start | Say nothing (a throwaway profile each time) |
| A service you use daily | Once: "Open a sign-in window to create the saved profile work". Later: "Open it with work" |
| Runs without a window | After signing in: "Save this sign-in as work". Later: "Use the saved sign-in work" |

> Pages you view while signed in, and their screenshots when Vision is used, are sent to Jev (TypeSafe API).

Do not tell your agent passwords. You type them into the window yourself. See [Sessions and sign-in](../reference/configuration.md#sessions-and-sign-in).

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| `TYPESAFE_API_KEY` is not set | Export it in your shell profile and restart the coding agent. `.env` is not read |
| It stops on the way (stuck) | Ask your agent to add a `note` saying where on the page to look and continue |
| It asks again for a value you gave | Give the value again under the field's name on the page |
| It stops because the result is uncertain | Do not let it try again. Check on the page or in the service whether it went through, and decide yourself |
| Draft steps are not used | If the trial was good, say "approve it" |
| Approved steps are not used | Run `wiz-browser doctor`, or ask your agent why |
| Navigation is refused | Name the sites it may visit, including those the sign-in goes through |
| Google sign-in or another service refuses the automated browser | [Remove the mark from the browser](site-testing.md#remove-the-mark-from-the-browser) |
| Windows Chrome does not start from WSL | Turn on [mirrored networking](../reference/browsers.md#using-windows-chrome-from-wsl) |
| A browser from `browsers.json` does not work | `wiz-browser doctor --browser NAME` |
