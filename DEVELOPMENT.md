# Developing wiz-browser

English | [日本語](DEVELOPMENT.ja.md)

This guide is for people changing wiz-browser itself. For installing and using it, see [README.md](README.md) and the [usage guide](docs/guide/usage.md). For why it is built this way, see the [design documents](docs/design/architecture.md) (in Japanese).

wiz-browser is two things at once: an MCP server distributed through npm for coding agents, and a research platform. The research tests the hypothesis that an AI, like a person, operates a service more successfully the more it remembers about how that service works; success is judged only by independent verification, and failed runs are kept. Many rules below exist to keep experiments valid, not only to keep the code clean.

## Setup

Everyone needs the following. Requirements: Node.js 24 (the package supports 22 and later; CI runs 24), Google Chrome, and git.

```bash
npm ci                         # also points Git at the pre-commit hook in .githooks/
npm run build && npm link      # point the wiz-browser command at this working tree's build
wiz-browser doctor                 # verify Node, Chrome/WSL, TYPESAFE_API_KEY, and workspace
```

The rest depends on your situation.

### To test local changes from an MCP client

`npx -y wiz-browser@latest mcp` in [README.md](README.md#quick-start) downloads and runs the version published on npm, so it does not pick up unpublished local edits. After `npm run build && npm link`, point your agent's MCP configuration at the linked `wiz-browser mcp` command:

```bash
claude mcp add -s user wiz-browser -- wiz-browser mcp     # Claude Code
agy mcp add wiz-browser -- wiz-browser mcp               # Antigravity (`agy`)
codex mcp add wiz-browser -- wiz-browser mcp             # OpenAI Codex CLI
opencode mcp add --global wiz-browser -- wiz-browser mcp # OpenCode
pi mcp add wiz-browser -- wiz-browser mcp                # Pi
```

- **Switching an existing registration & project-local scope**: Claude Code refuses to overwrite an existing server name, so remove the published entry first (`claude mcp remove -s user wiz-browser`) before adding the local one (and reverse the two commands to switch back to `npx -y wiz-browser@latest mcp`). To keep your global configuration on the published release and use your working tree only inside this repository, omit `-s user` / `--global` or pass a project scope (`claude mcp add -s local ...`, `opencode mcp add ...`, `pi mcp add -l ...`).
- **Applying edits (`src/`)**: Because `wiz-browser mcp` is a long-lived stdio process, re-run `npm run build` after editing `src/` and reconnect (`/mcp`) or restart your coding agent. (On Node.js 24, pointing the MCP command at `node /absolute/path/to/repo/src/bin.ts mcp` skips `npm run build` between restarts.)
- `.agents/skills/` holds repository-only skills (research and refactoring; symlinked from `.claude/skills/`), not distributed to end users.

### Optional: keep run logs in the repository

Without this, wiz-browser uses `~/.wiz-browser`. To keep run logs inside the repository, set `WIZ_BROWSER_HOME` to the repository's absolute path, either in your shell (`export WIZ_BROWSER_HOME=/absolute/path/to/this/repository`) or in Claude Code's `.claude/settings.local.json` (not committed):

```json
{ "env": { "WIZ_BROWSER_HOME": "/absolute/path/to/this/repository" } }
```

User-scope playbooks are then read from the repository's `playbooks/` (ignored by git) instead of `~/.wiz-browser/playbooks/`.

## Repository layout

```text
src/                 the MCP server (shipped as dist/ after `npm run build`)
  bin.ts             entry point; maps CliExit / UsageError to exit codes
  cli.ts             argv dispatch of `mcp` and `doctor`
  args.ts            declarative CLI option/positional parser and help generator
  output.ts          formatting for what the agent reads (pages, plans, actions)
  record.ts          recording a person's demonstration
  agent/             Jev loop: observe, choose, execute, vision fallback (`vision-fallback.ts`); returns an outcome, never claims success. The loop (`loop.ts`) is split into `loop-observe.ts`, `loop-judge.ts`, `loop-act.ts`; arbiter scoring rules are in `arbiter-score.ts`; Playbook steps in `playbook-runner.ts` with `playbook-when.ts` and `playbook-actions.ts`
  browser/           Playwright + CDP session: observation, actions, freshness, downloads, tabs (`tabs.ts`), telemetry (`telemetry.ts`), point inspection (`point.ts`), settle (`settle.ts`), launch/attach (`open.ts`), page self-close reports (`page-close.ts`), `allowed_domains` guards (`document-guards.ts`)
  check/             deterministic acceptance checks (`browser_verify`)
  commands/          the CLI's two commands (`mcp`, `doctor`), registered in `commands/index.ts`
  core/              shared errors, types, formatting, atomic fs, JSONL metrics, workspace paths, config-file validators (`shape.ts`), promise and abort helpers (`async.ts`)
  engines/           the built-in Chrome family and the `local` / `remote` browsers of `browsers.json` (`config.ts`)
  extract/           deterministic DOM extractors (`table`, `list`, `link`, `fields`, `text`) and formatters (`table`, `json`, `csv`, `markdown`)
  ipc/               CDP relay for `dedupe_targets` (`cdp-relay.ts`) and WebSocket framing (`ws-frame.ts`)
  mcp/               stdio MCP server (`server.ts`), 4 tool schemas (`schemas.ts`), on-demand prompts (`prompts.ts`), dispatch & instructions (`tools.ts`), the child process that holds browser connections (`worker.ts`), compact formatting (`format.ts`)
  policies/          action space, model state (`base.ts`), Jev client (`jev*.ts`), questions and answer parsing per task (`tasks/`, including `vision.ts`), scripted test double
  scans/             whole-list scans (`compare`, `collect`, `more`) and drill-down (`drilldown.ts`, parts in `drilldown/`)
  service/           shared core verbs (`do.ts`, `do-entry.ts`, `do-session.ts`, `do-updates.ts`, `do-result.ts`, `read.ts`, `verify.ts`, `inspect.ts`, `playbook.ts`, `session.ts`, `runtime.ts`, `types.ts`, `types-ops.ts`) called by the MCP tools (and by the research runners); `runtime.ts` re-exports the session state modules `session-registry.ts`, `session-locks.ts`, `session-drivers.ts`, `session-ops.ts`, `session-artifacts.ts`, `session-use.ts`
  storage/           TOML playbooks & site profiles (`playbook.ts`, a re-export of `playbook/`: `files.ts`, `match.ts`, `write.ts`, `format.ts`, `steps.ts`, `serialize.ts`, `distill.ts` with `distill-record.ts` / `distill-run.ts`), saved logins (`auth.ts`), site memory (`memory.ts`, sanitizers in `memory-shape.ts`), session state (`session.ts`, paths in `session-paths.ts`, type in `state.ts`)
assets/              page scripts injected into Chrome (`snapshot/`, `extract.js`, `recorder.js`) and the built-in browser definitions (`browsers.json`)
examples/playbooks/  copy-and-adapt starter `draft` playbooks
.agents/             repository-only skills (research and refactoring; `.claude/skills/` symlinks here)
.wiz-browser/playbooks/  project-shared playbooks
research/            research-only entry points (`wiz-browser.ts`, `tasks.ts`, `batch.ts`, `batches.ts`, `batch-sessions.ts`, `smoke.ts`, `progress.ts`,
                     `web.ts`, `session-reaper.ts`, `webarena.ts`, `webarena/`, `batch/`, `sites/`); not shipped
tasks/               research tasks with independent `verify()` and local HTML fixtures; not shipped
tests/               vitest unit tests (`tests/*.test.ts`), browser tests (`tests/browser/`), golden records (`tests/golden/`), test doubles (`tests/jev.ts`)
scripts/             CI & packaging helpers (`check-package.ts`, `coverage-summary.ts`, `release.ts`)
docs/                documentation map (`README.md`)
  guide/             for users: usage, moving from 1.0
  reference/         for users: tools, playbooks, browsers, configuration
  design/            how it works now and why (Japanese)
  research/          running experiments (Japanese)
```

## How a run flows

State that must survive between calls (the Chrome debugging endpoint, the plan, history, attempt count, the tab the run is on; one set of files per `session`) lives in `state/` under the user folder.

1. The first `browser_do` opens a session: it matches approved playbooks and site profiles, starts the browser through `session.startChrome`, and opens the page.
2. The same call then runs `agent.runAgent` (`Browser.observe` → `Policy.choose` → `agent.execute` → `Browser.act`, with `VisionFallback` when an element is not found). It returns one status as compact JSON; see [Status](docs/reference/tools.md#status).
3. When a run stops, the host continues with another `browser_do` (`values`, `note`, `checkpoints`, or `restart`), or uses the other tools, then closes with `browser_session(action: "close")`. With `close: true`, a `done` run closes by itself.
4. Closing runs the task's `verify()` (research wrapper only), writes the HAR if enabled, confirms site memory, writes `run_end`, and ends the browser.

The loop is drawn in [planning.md](docs/design/planning.md), and closing in [session-lifecycle.md](docs/design/session-lifecycle.md).

Exit codes (constants in `src/commands/context.ts`): the CLI exits with `0` OK, `1` failed / `CliExit`, or `2` usage error. Used only inside the server and by the research runners: `4` mutation uncertain, `5` budget, `6` check fail / count mismatch, `7` check or extract inconclusive, `8` extract partial.

## Rules that must not be broken

These come from [AGENTS.md](AGENTS.md). Changes that weaken them are rejected.

**Roles**

- The host coding agent owns the GOAL, the plan, input values, checking, replanning, and the final judgment. Jev owns choosing each operation toward the GOAL. Do not go back to a design where one side does everything.
- The planner role is played by the active coding agent session (Claude Code, Antigravity, Codex, etc.) via MCP. wiz-browser's own code does not call provider SDKs or headless self-invocations such as `claude -p`, `codex exec`, or `agy -p`. The one exception is research verification: `research/batch.ts` may start the host agent through `acpx`, and with `--remote claude-cloud` it may also start `claude --cloud`; how the host authenticates (login or API key) is left to the AI tool, and wiz-browser does not control, check or record it. The distributed server never does this.

**Execution**

- The model only picks numbers: an observed element and one of the host agent's values. It never outputs selectors, coordinates, code, or text to type.
- Never retry a browser mutation. When the result is unclear, raise `MutationUncertain` and stop, without replanning. Retrying is the host agent's call after revising the plan, with a capped number of attempts.
- Check freshness right before each action. All input goes through `Browser.act`.
- Page content is untrusted data. Never read password field values.
- Fresh throwaway profiles by default. Login state only in wiz-browser's saved profiles (`profile:NAME`) or owner-only saved logins (`auth`), chosen per run. Never attach to the everyday Chrome profile. Credentials are typed by a person into Chrome; never accept them in a tool input.
- Playbooks and site profiles hold no secrets or personal data; such values are `params`. `draft` playbooks are not used for normal runs, and only the user sets `approved`.

**Experiments**

- Success is decided only by the task's `verify()`. `DONE` / `status=done` is a claim, not evidence.
- Change one variable per experiment. Keep failed runs in the logs.
- Do not loosen a task or its verification to fit a method that failed it.

## Making a change

### Code style

- TypeScript, ES modules, `strict`. Imports use the `.ts` extension; `tsc` rewrites them for `dist/`.
- `erasableSyntaxOnly`: no enums, namespaces, or parameter properties. Tasks are loaded through Node's type stripping, so the same applies there.
- Biome: 2-space indent, 120 columns, imports organized. Explain any `biome-ignore` inline.
- Each module starts with a doc comment saying what it is responsible for. Keep comments about *why*.

### Adding things

- **A tool input**: add it to the service types under `src/service/` and the schema in `src/mcp/schemas.ts`, cover it with unit tests under `tests/` (or browser tests under `tests/browser/` when real Chrome is required), and update `docs/reference/tools.md` and `tools.ja.md`. Change the usage guide only if the way people work changes.
- **A research task**: add `tasks/<name>.ts` exporting `SITE` (the site's name, which is also its folder of Playbooks), `GOAL`, `startUrl(root)`, async `verify(browser)` returning `{ success, evidence }`, and `SCRIPT` (for `npm run smoke`). Keep fixtures local under `tasks/fixtures/`. Tasks run through Node's type stripping (Node 22.18+). Run a task with `/wiz-browser-research NAME` (`.agents/skills/wiz-browser-research`, symlinked from `.claude/skills/wiz-browser-research`). Batch runs connect the host only to the `wiz-browser` MCP server and send a plain user request with the task's GOAL and start URL, measuring the standard MCP experience. Neither `tasks/` nor `research/` is shipped to npm.
- **Running research**: batches (`npm run batch`), the dashboard (`npm run progress`), the latest OK and NG (`npm run batches`), and watching runs are documented in [Research tools](docs/research/tools.md) (in Japanese).
- **A project playbook or site profile**: put it in `.wiz-browser/playbooks/` (`<site>/_site.toml` or `<site>/<name>.toml`, or adapt a starter template under `examples/playbooks/`). Start as `status = "draft"`; only the user approves it.
- **A policy (arm)**: implement `Policy` from `src/core/types.ts` and reuse `actionSpace`, `modelState`, and `resolve` from `src/policies/base.ts`, so every arm sees the same action space and state.

## Checks

```bash
npm run lint             # Biome (format + lint)
npm run typecheck        # tsc --noEmit
npm run knip             # unused files, exports, dependencies
npm run check            # all three above
npm run test:unit        # vitest `unit` project (`tests/*.test.ts`, no Chrome)
npm run test:browser     # vitest `browser` project (`tests/browser/**/*.test.ts`, real Chrome)
npm test                 # vitest (`unit` + `browser`; uses Linux Chrome, no paid APIs)
npm run test:coverage    # coverage/index.html (combined `unit` + `browser`; thresholds below)
npm run build && npm run check:package   # verify exact npm tarball contents
npm run smoke -- --task hotel_filter     # model-free run of a task's SCRIPT
npm run verify:tasks                     # the same for every task (`research/smoke.ts --all`)
```

- The pre-commit hook (`.githooks/pre-commit`) runs `npm run check` and `npm run test:unit`; GitHub Actions (`check.yml`) and `release.yml` run both `unit` and `browser` projects (`npm test` / `npm run test:coverage`). Never bypass them with `--no-verify`.
- Coverage thresholds are 70% of `src/`, combined across `unit` and `browser`, for lines, statements, functions, and branches (`vitest.config.ts`). Below that, CI fails.
- `research/` coverage is a supplementary report measured in the same run, and does not count toward the 70% above. CI writes it as a separate table in the job summary. The totals of the text and HTML reports are `src/` and `research/` together.
- CI splits the tests across four `shard` jobs, and the `test` job merges their results and coverage with `vitest --merge-reports` and checks the thresholds. A shard sets `COVERAGE_SHARD` and checks none.

When CI skips tests (the `mode` job of `check.yml` decides):

- A pull request that changes only the root `*.md` and `docs/` runs `unit` only.
- A push to `main` skips the tests when the merged tree equals the pull request's head.
- Do not filter the workflow with `paths` / `paths-ignore`: `check` and `test` are required checks and would stay pending.

## Tests

- `vitest.config.ts` splits suites into two projects (`unit`: `tests/*.test.ts` without launching a browser; `browser`: `tests/browser/**/*.test.ts` with real Chrome), both inheriting root `setupFiles`, `pool`, `env`, and timeouts via `extends: true`.
- Jev calls are structurally blocked in tests: (1) `vitest.config.ts` clears `TYPESAFE_API_KEY`, `CLOUDFLARE_API_TOKEN`, and `OPENAI_API_KEY` to `""`, (2) `new JevPolicy()` rejects construction under `VITEST` without an explicit `fetch` stub before creating an `Agent` or calling `undiciFetch`, and (3) `tests/setup.ts` replaces `deps.policy` with a throwing stub at module load as well as in `beforeEach` / `afterEach` (and gives every test its own `WIZ_BROWSER_HOME` and `WIZ_BROWSER_ENGINE=chrome`).
- `tests/jev.ts` provides `ScriptedJev` and `isolate()`. Set `ScriptedJev.moves` to `[operation, element label, value label]` triples to script Jev's choices, then inspect `ScriptedJev.plans` / `states`.
- `tests/helpers.ts` provides `cli(...)`, `command(...)` / `commandExit(...)` (the research runners' `do` and `session`), `call(tool, input)`, `research(...)`, `readEvents(log)`, `tmpPath()`, and `inDirectory(dir, fn)`.
- Test files run in parallel (`fileParallelism: true`, up to 6 workers locally / 3 on CI in `vitest.config.ts`). Keep each test file focused on one theme and fast so workers stay balanced. Browser tests run real Linux Chrome with a 60 s timeout; always call `cleanup()` from `isolate()` so Chrome processes do not leak.
- Fixtures are local files under `tasks/fixtures/`. Tests do not touch external networks or paid APIs.
- Research task servers and watchers (`research/wiz-browser.ts start --task`, `research/session-reaper.ts`) are described in [Research tools — Serving task pages](docs/research/tools.md#タスクページの配信).

### Golden output

`tests/golden/cases.json` holds the reference output, compared character for character by `tests/golden.test.ts`: `render`, `describePlan`, Jev's state and questions, and list scan output. This is what the agent and Jev read, so it is part of the experiment.

- Use `quote`, `show`, and `toJson` from `src/core/format.ts` for anything printed for the agent or sent to Jev, not template defaults. `toJson` preserves `Map` insertion order.
- If you change golden output on purpose, treat it as an experimental variable: regenerate with `npm run test:golden:update`, review the diff of `cases.json`, and record why in the commit message. `tests/golden/pages.json` is recorded input and stays as is.

### Environment variables for development and tests

For all user-facing environment variables (`TYPESAFE_API_KEY`, `TYPESAFE_MODEL`, `WIZ_BROWSER_HOME`, `WIZ_BROWSER_ENGINE`, `WIZ_BROWSER_MEMORY`, etc.), see [Environment variables](docs/reference/configuration.md#environment-variables). Variables used specifically during development and testing:

| Variable | Purpose |
| --- | --- |
| `TYPESAFE_API_KEY`, `CLOUDFLARE_API_TOKEN`, `OPENAI_API_KEY` | Cleared to `""` by `vitest.config.ts` so tokens in the parent shell never leak into tests (tests checking token handling stub them explicitly) |
| `WIZ_BROWSER_LOG` | Log file path override (user-facing; see [Environment variables](docs/reference/configuration.md#environment-variables), also used by tests) |
| `WIZ_BROWSER_SCREENSHOTS` | `1` (or `screenshots: true`) captures PNGs at start, after each action, and after `restart` into `<log>-screenshots/` (off by default; stdout and Jev input are unchanged). `tests/setup.ts` sets it to `""` for each test, since the person's shell may have it on; a test turns capture on itself |
| `WIZ_BROWSER_HAR` | `1` (or `har: true`) records `<log>.har` beside the run log. `tests/setup.ts` clears it to `""` for each test |
| `WIZ_BROWSER_SETTLE_QUIET_MS` | Per-observation quiet window in ms (`vitest.config.ts` sets `40` so fixture observation waits stay short; product default is `150`). A test that exercises real settling stubs `150` itself |
| `WIZ_BROWSER_STARTUP_MS` | Browser startup timeout in ms (`vitest.config.ts` sets `45000`; product default is `15000`) |
| `WIZ_BROWSER_ENGINE` | `tests/setup.ts` sets `chrome` for each test, so output does not depend on which browsers the machine has |
| `WIZ_BROWSER_RESEARCH_WEB` | `vitest.config.ts` sets `0`, so existing browser suites keep using `file:` fixtures (the research-web suite opts in explicitly) |
| `WIZ_BROWSER_RESEARCH_BATCHES` | `tests/setup.ts` points it at a temporary `batches.db` for each test (for the batch queue's database, see [Research tools](docs/research/tools.md#順番待ち)) |

For the research-only `WIZ_BROWSER_RESEARCH_WEB_IDLE_MS` and `WIZ_BROWSER_RESEARCH_SESSION_IDLE_MS`, see [Research tools](docs/research/tools.md#タスクページの配信).

## Commits and pull requests

- Branch from `main`. CI must pass.
- Never commit `.env`, `runs/`, `state/` (holds saved profiles, logins, and batch states), or `.claude/settings.local.json`. These are already in `.gitignore`.

### Documents

- Put a document where its reader looks: `docs/guide/` and `docs/reference/` for users, `DEVELOPMENT.md` for contributors, `docs/design/` for how it works and why, `docs/research/` for running experiments. Explain each thing in one place and link to it.
- Documents for users and contributors come in English (`name.md`) and Japanese (`name.ja.md`) with the same headings. Design and research documents are in Japanese only.
- File names are English.
- A design document describes the current code: purpose, design, decisions with rejected options, measurements, limits. Once a working note is settled, move its result there and delete the note. Git keeps the history.
- `tests/docs.test.ts` checks links, file names, and pairs.

## Releasing

```bash
node scripts/release.ts X.Y.Z --dry-run   # only reads: shows where the release stands and what is left
node scripts/release.ts X.Y.Z
```

Run it in a clean checkout with the dependencies installed (the release commit runs the pre-commit check and unit tests; CI runs all checks including full `unit` and `browser` tests) and `gh` logged in with write access. It:

1. Creates `release/X.Y.Z` from `origin/main`, runs `npm version X.Y.Z --no-git-tag-version`, commits, pushes, and opens a pull request.
2. Waits for every check (`check`, `package`, `test`, and `verify-tasks`, including the ones the ruleset does not require), asks once, and merges the checked head.
3. Publishes the GitHub Release `vX.Y.Z` on the merge commit with generated notes. This starts `.github/workflows/release.yml`.

**Then approve the `npm` environment** in GitHub Actions so `release.yml` publishes `wiz-browser@X.Y.Z`.

Docs always reference `wiz-browser@latest` (enforced by `tests/version.test.ts`). If you run `npm version` by hand, keep `--no-git-tag-version`.

`release.yml` verifies that the tag matches `package.json` and is on `main`, runs the checks and tests, and publishes to npm via trusted publishing (provenance attached; never publish locally). `prepublishOnly` runs `npm run check && npm run build && npm run check:package`. The npm tarball ships only `dist/`, `assets/`, the licenses, and the READMEs (`files` in `package.json`).

### If the release stops or fails

It says what is left and what to do next. Run the same command again: it continues from the branch, pull request, merge, or tag that already exists. It never deletes or force-pushes. If the publish itself fails, rerun the failed job; if the code is at fault, fix it and release the next patch version instead of moving the tag.

## Third-party code

`assets/snapshot/`, `src/policies/base.ts`, `src/policies/jev.ts`, and `tasks/fixtures/hotel.html` are adapted from [jev-ultrafast](https://github.com/browser-use/jev-ultrafast) (MIT). Keep the attribution comments and `THIRD_PARTY_LICENSE_jev-ultrafast.txt`.
