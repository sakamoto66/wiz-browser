<div align="center">
  <img src="docs/media/icon.png" alt="wiz-browser icon" width="132" />
  <h1>wiz-browser</h1>
  <p><strong>A browser MCP server for coding agents. Your agent plans and checks; Jev does the clicking.</strong></p>
  <p>
    English | <a href="README.ja.md">日本語</a>
  </p>
  <p>
    <a href="https://www.npmjs.com/package/wiz-browser"><img src="https://img.shields.io/npm/v/wiz-browser.svg" alt="npm version" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg" alt="Node.js >= 22" />
  </p>
</div>

**wiz-browser** gives your coding agent (**Claude Code**, **Antigravity**, **OpenAI Codex CLI**, **OpenCode**, **Pi**, or any MCP client) an isolated browser through **7 MCP tools**.

Your agent writes a checklist of what must become true, supplies the values, and judges the result. **Jev** (TypeSafe's fast decision model) picks each operation on the page, so your agent's LLM does not spend tokens on every click, scroll, and screenshot.

> [!NOTE]
> **Data sent externally:** The text, interactive elements, and (on visual fallback, numeric-guard checks, or visual Q&A/checks) viewport JPEG screenshots of pages operated by wiz-browser are sent to **Jev (the TypeSafe API)**, including signed-in pages when using a saved `profile` or `auth`. See [Safety and privacy](#safety-and-privacy).

---

## How it works

1. Your agent calls `browser_do` with a goal and an address. wiz-browser opens the page and returns `needs_plan` with the fields it sees.
2. Your agent sends a checklist and the values to enter.
3. Jev works through the checklist until every item is done, or stops and says why.
4. Your agent checks the result, changes the checklist if something is missing, and closes the session.

## Key features

- **Jev picks, code checks.** Jev chooses only among elements that are on the page and values your agent supplied. Code judges the conditions it can read, refuses unsafe operations, and stops loops.
- **DOM first, Vision when needed.** If an element is not in the DOM (canvas, unlabeled icons), Jev looks at an image of the viewport. No images go to your agent's LLM.
- **Approved playbooks.** Save steps and facts about a site as TOML, approve them, and share them through Git. Drafts are not used in normal runs.
- **Your choice of browser.** Chrome works out of the box. Add other local or cloud browsers in `browsers.json`.
- **Safe defaults.** Throwaway profile, no blind retries, `read_only` and `allow_domains` enforced in code.

## The 7 MCP tools

| Tool | What it does |
| --- | --- |
| `browser_do` | Work toward a goal through a checklist |
| `browser_read` | Read a page, extract tables and lists, open each row's details, or ask about what is visible |
| `browser_act` | One operation |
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
| [Moving from 1.0 to 2.0](docs/guide/migration-v2.md) | Update commands, browsers, and environment variables |
| [Tools](docs/reference/tools.md) | Look up inputs, the checklist, and statuses |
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

### 1. Set `TYPESAFE_API_KEY`

```bash
echo 'export TYPESAFE_API_KEY=...' >> ~/.bashrc   # or ~/.zshrc
# Optional: export TYPESAFE_MODEL=jev-1.16.0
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
npx -y wiz-browser@latest doctor          # check Node, Chrome, TYPESAFE_API_KEY, workspace
npx -y wiz-browser@latest doctor --vision # optional: verify Jev Vision box API with a 320x320 test image
```

---

## Safety and privacy

- **What leaves your machine:** Text and interactive targets of operated pages, plus compressed viewport JPEG screenshots when visual fallback, numeric-guard checks, `visual_target`, `mode: "visual"`, or `visual:` checks are used, are sent to **Jev (TypeSafe API)**.
- **Isolated profiles:** Throwaway temporary profiles by default (deleted on close). Saved profiles (`profile`) and saved logins (`auth`) are opt-in per run; everyday Chrome profiles are never touched.
- **Credentials stay with you:** Passwords, 2FA codes, and CAPTCHAs are entered directly by you in a `headed: true` Chrome window (`needs_human`). Password field values are never read.
- **No blind mutation retries:** Changing actions check freshness immediately before executing and stop with `uncertain` if interrupted.
- **Untrusted page content:** Page text, console output, and recordings are treated strictly as data, never instructions.
- **Draft-before-approve:** Playbooks saved from sessions or recordings always start as `status = "draft"` with values redacted into `params` and are used in normal runs only after you approve them (`approve`).

---

## License & Acknowledgments

MIT License ([LICENSE](LICENSE)).

`assets/snapshot/`, `src/policies/base.ts`, `src/policies/jev.ts`, and `tasks/fixtures/hotel.html` are adapted from [jev-ultrafast](https://github.com/browser-use/jev-ultrafast) (MIT). See [THIRD_PARTY_LICENSE_jev-ultrafast.txt](THIRD_PARTY_LICENSE_jev-ultrafast.txt).
