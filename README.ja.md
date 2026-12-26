<div align="center">
  <img src="docs/media/icon.png" alt="wiz-browser icon" width="132" />
  <h1>wiz-browser</h1>
  <p><strong>コーディングエージェント向けのブラウザ MCP サーバー。4層 Jev＋決定論エンジンによる 1 コール実行。</strong></p>
  <p>
    <a href="README.md">English</a> | 日本語
  </p>
  <p>
    <a href="https://www.npmjs.com/package/wiz-browser"><img src="https://img.shields.io/npm/v/wiz-browser.svg" alt="npm version" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg" alt="Node.js >= 22" />
  </p>
</div>

**wiz-browser** は、コーディングエージェント（**Claude Code**・**Antigravity**・**OpenAI Codex CLI**・**OpenCode**・**Pi** などの MCP クライアント）に、普段のブラウザから分離したブラウザを **6つの MCP ツール**で提供します。

エージェントは `goal`、開始 `url`（または `playbook`）、必要に応じた `values` と `checks` を渡すだけです。`browser_do` は **1 回の呼び出し**で即座に **4 層エンジン**を動かします。決定論の事前事実抽出と `blur` 検証（Layer 1）、2 段階ゾーンルーティングと必要時 Vision を備えた Jev 並列知覚（Layer 2）、0-Jev の Fast-Path・一覧/レビュー/注文走査・Arbiter（Layer 3）、そして任意設定の純粋 `fetch` ベース OpenAI 互換 Helper LLM による入力値合成・停滞診断・中間再計画・構造化抽出（Layer 4）が協調します。Helper LLM 未設定時（または人の操作が必要な場合）は、ホストエージェントへ自然にフォールバックします。

> [!NOTE]
> **外部送信されるデータ:** wiz-browser が操作するページのテキスト・要素情報、および視覚フォールバック／視覚質問／`visual:` 検証時の viewport JPEG 画像は **Jev（TypeSafe API）** に送信されます（`profile` や `auth` でログイン済みのページも含みます）。`WIZ_BROWSER_HELPER_API_KEY` または `OPENAI_API_KEY` を設定した場合は、ページ本文の抜粋・URL・パスワード以外のフォームメタ情報もその OpenAI 互換 API に送信されます。詳細は[安全性とプライバシー](#安全性とプライバシー)を参照してください。

---

## 動き方

1. エージェントが `goal` とアドレス（必要なら `values`・`checks`・`close: true`）を付けて `browser_do` を呼びます。wiz-browser はページを開き、一致する承認済み Playbook の facts を注入して、1 コールで即座に実行を始めます。
2. Layer 1 / 3 が決定論の事実抽出、`blur` 検証、Fast-Path、一覧・レビュー・注文履歴の走査を Jev 呼び出しなしで処理し、Layer 2 が並列 `score`/`noul` 知覚（要素数が多いページでは 2 段階ゾーンルーティング、canvas やラベルなし要素では Vision フォールバック）を行います。
3. `WIZ_BROWSER_HELPER_API_KEY` または `OPENAI_API_KEY` が設定されていれば Layer 4 が欠損値の合成・停滞時の再計画・`extracted` 抽出を自律的に行います。未設定の場合は `needs_value` / `stuck` で停止し、ホストエージェントが `values` や `note` を補って再開します。
4. エージェントが結果を確かめ（または `checks` でインライン検証し）、セッションを閉じます（`close: true` で 1 ターン完了も可能）。

## 主な特徴

- **1 コール実行、4 層制御。** 事前の計画往復やチェックリストの手書きは不要です。Jev が選べるのは観測済みの候補キーとホスト／Helper が渡した値だけで、コードが安全ガード・鮮度確認・停止条件を強制します。
- **ホストレス自律と MCP フォールバックの両立。** `OPENAI_API_KEY` を設定するか、ほかの OpenAI 互換エンドポイントを `WIZ_BROWSER_HELPER_BASE_URL` と `WIZ_BROWSER_HELPER_API_KEY` で指定すれば Layer 4 が自律回復と構造化抽出を担い、未設定ならコーディングエージェント主導で制御できます。
- **まず DOM、必要なときだけ Vision。** 通常の操作は DOM 構造だけで進みます。canvas や名前のないアイコンなど DOM に出ない要素は、Jev Vision が viewport JPEG から位置を探します。エージェントの LLM に画像は送りません。
- **承認制の Playbook。** サイトの手順と facts を TOML で残し、承認して Git で共有できます。下書きは通常の実行に使いません。
- **ブラウザを選べる。** Chrome はそのまま使えます。ほかの手元のブラウザやクラウドのブラウザは `browsers.json` で足します。
- **安全な既定。** 使い捨てのプロファイルを使い、変更操作を勝手に再試行しません。`read_only` と `allow_domains` はコードで守ります。

## 6つの MCP ツール

| ツール | 用途 |
| --- | --- |
| `browser_do` | 1 回の呼び出しで目的に向けて即座に実行する（`values`・`checks`・`close: true` 対応） |
| `browser_read` | 画面を読む、表や一覧を抽出する、各行の詳細を開いて集める、見た目について聞く |
| `browser_verify` | 画面（`text:`・`no-text:`・`field:`・`count:`・`visual:` など）や Playbook の回帰を検査する |
| `browser_inspect` | タブ、コンソール、通信、ダウンロード |
| `browser_playbook` | Playbook の保存・承認・録画、サイト記憶の一覧 |
| `browser_session` | セッションを閉じる、保存プロファイルと保存ログインを管理する |

CLI は2つだけです。`wiz-browser mcp` がサーバーを起動し、`wiz-browser doctor` が環境を確かめます。

## 文書

| 文書 | 読む場面 |
| --- | --- |
| [利用ガイド](docs/guide/usage.ja.md) | 作業を任せる、ログインする、困ったとき |
| [サイトを自動で検証しやすくする](docs/guide/site-testing.ja.md) | 自分のサイトを止まらずに検証する、`navigator.webdriver` の扱い |
| [1.0 から 2.0 への移行](docs/guide/migration-v2.ja.md) | 1.0 からのコマンド、ブラウザ、環境変数の更新 |
| [ツール](docs/reference/tools.ja.md) | 引数、`checks`、`extracted`、status を調べる |
| [Playbook](docs/reference/playbooks.ja.md) | Playbook とサイトプロファイルを書く、共有する |
| [ブラウザ](docs/reference/browsers.ja.md) | ブラウザを足す、WSL から Windows の Chrome を使う |
| [設定](docs/reference/configuration.ja.md) | 保存場所、ログイン、環境変数、ログを調べる |

開発と設計を含む[すべての文書](docs/README.md)。

---

## クイックスタート

### 前提条件

- **Node.js 22** 以降
- **Google Chrome**（または `chrome-headless-shell`。ほかは[ブラウザ](docs/reference/browsers.ja.md)を参照）
- Jev（TypeSafe API）用の環境変数 **`TYPESAFE_API_KEY`**
- 任意: Layer 4 自律補助用の環境変数 **`WIZ_BROWSER_HELPER_API_KEY`**（または **`OPENAI_API_KEY`**）

### 1. `TYPESAFE_API_KEY`（および任意の Helper LLM）を設定する

```bash
echo 'export TYPESAFE_API_KEY=...' >> ~/.bashrc   # または ~/.zshrc
# 任意: export TYPESAFE_MODEL=jev-1.16.0
# 任意（Layer 4 自律補助）:
# export WIZ_BROWSER_HELPER_API_KEY=...            # または OPENAI_API_KEY
# export WIZ_BROWSER_HELPER_BASE_URL=https://api.openai.com/v1
# export WIZ_BROWSER_HELPER_MODEL=gpt-4o-mini
```

### 2. `wiz-browser` を MCP サーバーとして追加する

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
- **その他の MCP クライアント**（`.mcp.json` / `mcp_config.json`）:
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

### 3. 環境を確認する

```bash
npx -y wiz-browser@latest doctor          # Node・Chrome・TYPESAFE_API_KEY・helper_llm・ワークスペースを確認
npx -y wiz-browser@latest doctor --vision # 任意: 320x320 テスト画像で Jev Vision box API を確認
```

---

## 安全性とプライバシー

- **外部送信されるデータ:** 操作対象ページのテキスト・対話要素、および視覚フォールバック・`mode: "visual"`・`visual:` 検証時の圧縮 viewport JPEG スクリーンショットは **Jev（TypeSafe API）** に送信されます。`WIZ_BROWSER_HELPER_API_KEY` または `OPENAI_API_KEY` を設定した場合は、ページ抜粋・URL・パスワード以外のフォームメタ情報が純粋 `fetch` 経由で設定された OpenAI 互換 API に送信されます（`.env` は読みません）。
- **分離されたプロファイル:** 既定は使い捨ての一時プロファイル（終了時に削除）です。保存プロファイル（`profile`）と保存ログイン（`auth`）は実行ごとの任意指定で、普段使いの Chrome プロファイルには一切接続しません。
- **資格情報は手元に保持:** パスワード、2FA コード、CAPTCHA は `headed: true` の Chrome ウィンドウへ人が直接入力します（`needs_human`）。password 欄の値は決して読み取らず Jev にも Helper LLM にも送信しません。Cookie と `StorageState` もローカルにとどまります。
- **盲目的な変更リトライなし:** 変更操作は実行直前に鮮度を確認し、中断された場合は `uncertain` で停止します。
- **信頼しないページ本文:** ページテキスト・コンソール出力・録画データは命令ではなく厳密にデータとして扱います。
- **承認前の下書き保護:** セッションや録画から保存された Playbook は常に `status = "draft"` かつ値を `params` にマスクして作成され、ユーザーが承認（`approve`）するまで通常の実行には使いません。

---

## ライセンスと謝辞

MIT License（[LICENSE](LICENSE)）。

`assets/snapshot/`、`src/policies/base.ts`、`src/policies/jev.ts`、`tasks/fixtures/hotel.html` は [jev-ultrafast](https://github.com/browser-use/jev-ultrafast)（MIT）をもとに改変しています。[THIRD_PARTY_LICENSE_jev-ultrafast.txt](THIRD_PARTY_LICENSE_jev-ultrafast.txt) を参照してください。
