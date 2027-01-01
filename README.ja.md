<div align="center">
  <img src="docs/media/icon.png" alt="wiz-browser icon" width="132" />
  <h1>wiz-browser</h1>
  <p><strong>コーディングエージェント向けのブラウザ MCP サーバー。3層 Jev＋決定論エンジンによる 1 コール実行。</strong></p>
  <p>
    <a href="README.md">English</a> | 日本語
  </p>
  <p>
    <a href="https://www.npmjs.com/package/wiz-browser"><img src="https://img.shields.io/npm/v/wiz-browser.svg" alt="npm version" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg" alt="Node.js >= 22" />
  </p>
</div>

**wiz-browser** は、コーディングエージェント（**Claude Code**・**Antigravity**・**OpenAI Codex CLI**・**OpenCode**・**Pi** などの MCP クライアント）に、普段のブラウザから分離したブラウザを **4つの MCP ツール**で提供します。

エージェントは `goal`、開始 `url`（または `playbook`）、必要に応じた `values` と `checkpoints` を渡すだけです。`browser_do` は **1 回の呼び出し**で即座に **3 層エンジン**を動かします。決定論の事前事実抽出と `blur` 検証（Layer 1）、2 段階ゾーンルーティングと必要時 Vision を備えた Jev 並列知覚（Layer 2）、0-Jev の Fast-Path・一覧/レビュー/注文走査・Arbiter（Layer 3）です。wiz-browser は LLM を呼ばず、入力や判断が必要なときにホストエージェントへ制御を返します。

> [!NOTE]
> **外部送信されるデータ:** wiz-browser が操作するページのテキスト・要素情報、および視覚フォールバック／視覚質問／`visual:` 検証時の viewport JPEG 画像は **Jev（TypeSafe API）** に送信されます（`profile` や `auth` でログイン済みのページも含みます）。詳細は[安全性とプライバシー](#安全性とプライバシー)を参照してください。

---

## 動き方

1. エージェントが `goal` とアドレス（必要なら `values`・`checkpoints`・`close: true`）を付けて `browser_do` を呼びます。wiz-browser はページを開き、一致する承認済み Playbook の facts を注入して、1 コールで即座に実行を始めます。
2. Layer 1 / 3 が決定論の事実抽出、`blur` 検証、Fast-Path、一覧・レビュー・注文履歴の走査を Jev 呼び出しなしで処理し、Layer 2 が並列 `score`/`noul` 知覚（要素数が多いページでは 2 段階ゾーンルーティング、canvas やラベルなし要素では Vision フォールバック）を行います。
3. 入力や方針の見直しが必要なとき（`needs_value` / `stuck` / `needs_human`）は停止してホストエージェントへ制御を返し、`values`・`note`・`human_done` を補って再開します。止まった欄を訂正すると、その値で Playbook を展開し直して続きます。他の欄への `values`・`files` は、黙って無視されずエラーになります。
4. エージェントが結果を確かめ（または `checkpoints` でインライン検証し）、セッションを閉じます（`close: true` で 1 ターン完了も可能）。

## 主な特徴

- **1 コール実行、3 層制御。** 事前の計画往復やチェックリストの手書きは不要です。Jev が選べるのは観測済みの候補キーとホストが渡した値だけで、コードが安全ガード・鮮度確認・停止条件を強制します。
- **サーバー内に余分な LLM を持たない。** 計画・値の決定・最終回答はコーディングエージェントが担い、wiz-browser は Jev と決定論コードだけで動きます。
- **まず DOM、必要なときだけ Vision。** 通常の操作は DOM 構造だけで進みます。canvas や名前のないアイコンなど DOM に出ない要素は、Jev Vision が viewport JPEG から位置を探します。エージェントの LLM に画像は送りません。
- **承認制の Playbook。** サイトの手順と facts を TOML で残し、承認して Git で共有できます。下書きは通常の実行に使いません。
- **ブラウザを選べる。** Chrome はそのまま使えます。ほかの手元のブラウザやクラウドのブラウザは `browsers.json` で足します。
- **安全な既定。** 使い捨てのプロファイルを使い、変更操作を勝手に再試行しません。`read_only` と `allow_domains` はコードで守ります。

## 4つの MCP ツール

| ツール | 用途 |
| --- | --- |
| `browser_do` | 1 回の呼び出しで目的に向けて即座に実行する（自動一覧→詳細巡回・表/長文抽出・Jev Vision・`values`・`checkpoints`・`close: true` 対応） |
| `browser_verify` | 画面（`text:`・`no-text:`・`field:`・`count:`・`visual:` など）や Playbook の回帰を検査する |
| `browser_playbook` | Playbook の保存・承認・録画、サイト記憶の一覧 |
| `browser_session` | セッションを閉じる、コンソールと通信のログを読む、保存プロファイルと保存ログインを管理する |

CLI は2つだけです。`wiz-browser mcp` がサーバーを起動し、`wiz-browser doctor` が環境を確かめます。

## 文書

| 文書 | 読む場面 |
| --- | --- |
| [利用ガイド](docs/guide/usage.ja.md) | 作業を任せる、ログインする、困ったとき |
| [サイトを自動で検証しやすくする](docs/guide/site-testing.ja.md) | 自分のサイトを止まらずに検証する、`navigator.webdriver` の扱い |
| [1.0 から 2.0 への移行](docs/guide/migration-v2.ja.md) | 1.0 からのコマンド、ブラウザ、環境変数の更新 |
| [ツール](docs/reference/tools.ja.md) | 引数、`checkpoints`、status を調べる |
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

### 1. `TYPESAFE_API_KEY` を設定する

```bash
echo 'export TYPESAFE_API_KEY=...' >> ~/.bashrc   # または ~/.zshrc
# 任意: export TYPESAFE_MODEL=jev-1.16.0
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
npx -y wiz-browser@latest doctor          # Node・Chrome・TYPESAFE_API_KEY・ワークスペースを確認
npx -y wiz-browser@latest doctor --vision # 任意: 320x320 テスト画像で Jev Vision box API を確認
```

---

## 安全性とプライバシー

- **外部送信されるデータ:** 操作対象ページのテキスト・対話要素、および視覚フォールバック・視覚質問/完了確認・`visual:` 検証時の圧縮 viewport JPEG スクリーンショットは **Jev（TypeSafe API）** に送信されます（`aux.json`、`WIZ_BROWSER_AUX` / `WIZ_BROWSER_AUX_VISION`、または `aux` / `aux_vision` で有効にしたときだけ、設定した[補助モデル](docs/reference/configuration.ja.md#補助モデルauxjson)にも送信されます）。
- **分離されたプロファイル:** 既定は使い捨ての一時プロファイル（終了時に削除）です。保存プロファイル（`profile`）と保存ログイン（`auth`）は実行ごとの任意指定で、普段使いの Chrome プロファイルには一切接続しません。
- **資格情報は手元に保持:** パスワード、2FA コード、CAPTCHA は `headed: true` の Chrome ウィンドウへ人が直接入力します（窓のないセッションが `needs_human` で止まったら、そのセッションでは窓を開けられません。新しいセッションを `headed: true` で始めます）。password 欄の値は決して読み取らず Jev にも送信しません。Cookie と `StorageState` もローカルにとどまります。
- **盲目的な変更リトライなし:** 変更操作は実行直前に鮮度を確認し、中断された場合は `uncertain` で停止します。
- **信頼しないページ本文:** ページテキスト・コンソール出力・録画データは命令ではなく厳密にデータとして扱います。
- **承認前の下書き保護:** セッションや録画から保存された Playbook は常に `status = "draft"` かつ値を `params` にマスクして作成され、ユーザーが承認（`approve`）するまで通常の実行には使いません。

---

## ライセンスと謝辞

MIT License（[LICENSE](LICENSE)）。

`assets/snapshot/`、`src/policies/base.ts`、`src/policies/jev.ts`、`tasks/fixtures/hotel.html` は [jev-ultrafast](https://github.com/browser-use/jev-ultrafast)（MIT）をもとに改変しています。[THIRD_PARTY_LICENSE_jev-ultrafast.txt](THIRD_PARTY_LICENSE_jev-ultrafast.txt) を参照してください。
