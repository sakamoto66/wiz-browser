<div align="center">
  <img src="docs/media/icon.png" alt="wiz-browser icon" width="132" />
  <h1>wiz-browser</h1>
  <p><strong>A browser MCP server for coding agents. 1-call goal execution powered by a 4-layer Jev + deterministic engine.</strong></p>
  <p>
    English | <a href="README.ja.md">日本語</a>
  </p>
  <p>
    <a href="https://www.npmjs.com/package/wiz-browser"><img src="https://img.shields.io/npm/v/wiz-browser.svg" alt="npm version" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg" alt="Node.js >= 22" />
  </p>
</div>

**wiz-browser** gives your coding agent (**Claude Code**, **Antigravity**, **OpenAI Codex CLI**, **OpenCode**, **Pi**, or any MCP client) an isolated browser through **6 MCP tools**.

Your agent supplies the `goal`, starting `url` (or `playbook`), optional `values`, and optional `checks`. Inside `browser_do`, a **4-layer engine** runs immediately in **1 call**: deterministic pre-facts and `blur` verification (Layer 1), parallel Jev perception with 2-stage zone routing and on-demand Vision (Layer 2), zero-Jev fast-path rules, list/section scanners, and a deterministic arbiter (Layer 3), plus an optional `fetch`-based OpenAI-compatible Helper LLM for hostless value synthesis, stall diagnosis, mid-run replanning, and structured extraction (Layer 4). When the Helper LLM is not configured (or a step needs human input), control falls back cleanly to your host agent.

> [!NOTE]
> **Data sent externally:** The text, interactive elements, and (on visual fallback or `visual` Q&A/checks) viewport JPEG screenshots of operated pages are sent to **Jev (the TypeSafe API)**, including signed-in pages when using a saved `profile` or `auth`. If `WIZ_BROWSER_HELPER_API_KEY` or `OPENAI_API_KEY` is configured, page text excerpts, URLs, and non-password form metadata are also sent to that OpenAI-compatible endpoint. See [Safety and privacy](#safety-and-privacy).

---

## How it works

1. Your agent calls `browser_do` with a `goal` and an address (plus optional `values`, `checks`, and `close: true`). wiz-browser opens the page, injects any matching approved playbook facts, and starts executing immediately in 1 call.
2. Layer 1/3 handle deterministic facts, `blur` verification, fast-paths, and full list/review/order scans with 0 Jev calls; Layer 2 uses parallel `score`/`noul` Jev perception (with 2-stage zone routing on large pages and Vision fallback on canvases/unlabeled controls).
3. If `WIZ_BROWSER_HELPER_API_KEY` or `OPENAI_API_KEY` is set, Layer 4 handles missing field values, mid-run replanning, and `extracted` structured answers autonomously; otherwise wiz-browser pauses (`needs_value` / `stuck`) so your host agent can supply `values` or a `note` and resume.
4. Your agent checks the result (or passes `checks` inline) and closes the session (or uses `close: true` for one-shot completion).

## Key features

- **1-call execution, 4-layer control.** No mandatory planning round-trip or manual checklist authoring. Jev selects only from observed candidate keys and host/helper values; code enforces safety guards, freshness, and stopping conditions.
- **Hostless autonomy or MCP fallback.** Set `OPENAI_API_KEY`, or `WIZ_BROWSER_HELPER_API_KEY` with `WIZ_BROWSER_HELPER_BASE_URL` for another OpenAI-compatible endpoint, for autonomous Layer 4 recovery and structured extraction, or omit it to keep full control in your coding agent.
- **DOM first, Vision when needed.** Normal steps use structured DOM observation. If an element is on a canvas or unlabeled, Jev Vision locates it from a viewport JPEG. No images go to your agent's LLM.
- **Approved playbooks.** Save steps and facts about a site as TOML, approve them, and share them through Git. Drafts are not used in normal runs.
- **Your choice of browser.** Chrome works out of the box. Add other local or cloud browsers in `browsers.json`.
- **Safe defaults.** Throwaway profile, no blind retries, `read_only` and `allow_domains` enforced in code.

## The 6 MCP tools

| Tool | What it does |
| --- | --- |
| `browser_do` | Execute a browser goal immediately in 1 call (with optional `values`, `checks`, and `close: true`) |
| `browser_read` | Read a page, extract tables and lists, open each row's details, or ask about what is visible |
| `browser_verify` | Check a page (`text:`, `no-text:`, `field:`, `count:`, `visual:`, ...) or a playbook's regression checks |
| `browser_inspect` | Tabs, console, network, downloads |
| `browser_playbook` | Save, approve, and record playbooks; list site memory |
| `browser_session` | Close sessions; manage saved profiles and logins |

The CLI has two commands: `wiz-browser mcp` starts the server, and `wiz-browser doctor` checks the setup.

## Documentation

| Page | Read it to |
| --- | --- |
| [Usage guide](docs/guide/usage.md) | Delegate tasks, sign in, and fix common problems |
| [Making sites easy to test automatically](docs/guide/site-testing.md) | Test your own site without stops, and handle `navigator.webdriver` |
| [Moving from 1.0 to 2.0](docs/guide/migration-v2.md) | Update commands, browsers, and environment variables from 1.0 |
| [Tools](docs/reference/tools.md) | Look up inputs, `checks`, `extracted`, and statuses |
| [Playbooks](docs/reference/playbooks.md) | Write and share playbooks and site profiles |
| [Browsers](docs/reference/browsers.md) | Add a browser, or use Windows Chrome from WSL |
| [Configuration](docs/reference/configuration.md) | Look up files, sign-in, environment variables, and logs |

[All documentation](docs/README.md), including development and design.

---

## Quick start

### Prerequisites

- **Node.js 22** or later
- **Google Chrome** (or `chrome-headless-shell`; for others, see [Browsers](docs/reference/browsers.md))
- **`TYPESAFE_API_KEY`** environment variable for Jev (TypeSafe API)
- Optional: **`WIZ_BROWSER_HELPER_API_KEY`** (or **`OPENAI_API_KEY`**) for Layer 4 autonomous helper

### 1. Set `TYPESAFE_API_KEY` (and optional Helper LLM)

```bash
echo 'export TYPESAFE_API_KEY=...' >> ~/.bashrc   # or ~/.zshrc
# Optional: export TYPESAFE_MODEL=jev-1.16.0
# Optional (Layer 4 autonomous helper):
# export WIZ_BROWSER_HELPER_API_KEY=...            # or OPENAI_API_KEY
# export WIZ_BROWSER_HELPER_BASE_URL=https://api.openai.com/v1
# export WIZ_BROWSER_HELPER_MODEL=gpt-4o-mini
```

### 2. Add `wiz-browser` as an MCP server

- **Claude Code**:
  ```bash
  claude mcp add -s user wiz-browser -- npx -y wiz-browser@latest mcp
  ```
- **Antigravity (`agy`)**:
  ```bash
  agy mcp add wiz-browser -- npx -y wiz-browser@latest mcp
  ```
- **OpenAI Codex CLI**:
  ```bash
  codex mcp add wiz-browser -- npx -y wiz-browser@latest mcp
  ```
- **OpenCode**:
  ```bash
  opencode mcp add --global wiz-browser -- npx -y wiz-browser@latest mcp
  ```
- **Pi**:
  ```bash
  pi mcp add wiz-browser -- npx -y wiz-browser@latest mcp
  ```
- **Any MCP client** (`.mcp.json` / `mcp_config.json`):
  ```json
  {
    "mcpServers": {
      "wiz-browser": {
        "command": "npx",
        "args": ["-y", "wiz-browser@latest", "mcp"]
      }
    }
  }
  ```

### 3. Verify environment

```bash
npx -y wiz-browser@latest doctor          # check Node, Chrome, TYPESAFE_API_KEY, helper_llm, workspace
npx -y wiz-browser@latest doctor --vision # optional: verify Jev Vision box API with a 320x320 test image
```

---

## Safety and privacy

- **What leaves your machine:** Text and interactive targets of operated pages, plus compressed viewport JPEG screenshots when visual fallback, `mode: "visual"`, or `visual:` checks are used, are sent to **Jev (TypeSafe API)**. When `WIZ_BROWSER_HELPER_API_KEY` or `OPENAI_API_KEY` is set, page excerpts, URLs, and non-password form metadata are sent to the configured OpenAI-compatible API via `fetch` (`.env` is never read).
- **Isolated profiles:** Throwaway temporary profiles by default (deleted on close). Saved profiles (`profile`) and saved logins (`auth`) are opt-in per run; everyday Chrome profiles are never touched.
- **Credentials stay with you:** Passwords, 2FA codes, and CAPTCHAs are entered directly by you in a `headed: true` Chrome window (`needs_human`). Password field values are never read or sent to Jev or Helper LLM, and cookies/`StorageState` stay local.
- **No blind mutation retries:** Changing actions check freshness immediately before executing and stop with `uncertain` if interrupted.
- **Untrusted page content:** Page text, console output, and recordings are treated strictly as data, never instructions.
- **Draft-before-approve:** Playbooks saved from sessions or recordings always start as `status = "draft"` with values redacted into `params` and are used in normal runs only after you approve them (`approve`).

---

## License & Acknowledgments

MIT License ([LICENSE](LICENSE)).

`assets/snapshot/`, `src/policies/base.ts`, `src/policies/jev.ts`, and `tasks/fixtures/hotel.html` are adapted from [jev-ultrafast](https://github.com/browser-use/jev-ultrafast) (MIT). See [THIRD_PARTY_LICENSE_jev-ultrafast.txt](THIRD_PARTY_LICENSE_jev-ultrafast.txt).
