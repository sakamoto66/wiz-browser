# 1.0 から 2.0 への移行

[English](migration-v2.md) | 日本語

2.0 では、CLI のブラウザ操作コマンド、ブラウザごとの専用エンジン、旧版との互換処理をすべて削除しました。自動の変換はありません。

## 要点

1. 更新の前に、開いているセッションを閉じます。1.0 が順序つきの手順で保存したセッションは変換しません。閉じ忘れたセッションは、使おうとすると閉じるよう案内されます。
2. Chrome 以外のブラウザを使っていたら、[`browsers.json`](../reference/browsers.ja.md) に定義します。
3. `wiz-browser do` や `read` などを呼ぶスクリプトがあれば、コーディングエージェントから MCP ツールを使う形に変えます。
4. 古い環境変数とフォルダの名前を、下の表のとおりに変えます。
5. `wiz-browser doctor` を実行します。古い環境変数やフォルダが残っていれば、`legacy` の `[WARN]` 行に出ます。

`~/.wiz-browser/` の Playbook、サイトプロファイル、Chrome の保存プロファイル、保存ログイン、サイト記憶は、そのまま使えます。

## コマンド

| 1.0 | 2.0 |
| --- | --- |
| `wiz-browser do`・`read`・`act`・`verify`・`inspect`・`playbook`・`session` | MCP ツールの `browser_do`・`browser_verify`・`browser_playbook`・`browser_session`。`browser_read`・`browser_act`・`browser_inspect` は廃止。読み取りと操作は `browser_do`、コンソールと通信のログは `browser_session(action: "diagnostics")` で行う。CLI は `mcp` と `doctor` だけ |
| `playbook run --input rows.csv` | `browser_playbook(action: "run_batch", id, items)`。1行を1項目にする |
| `doctor --engine NAME` | `doctor --browser NAME` |

## `browser_do` とほかのツール

| 1.0 | 2.0 |
| --- | --- |
| `items`・`item_edits` | 廃止。2.x の初期にあった `checklist`・`checklist_edits` も廃止した。`goal`・`values`・`checkpoints` を使う |
| `mode: "explore"`・`browser_inspect(what: "findings")` | 廃止。`allow_domains` は残る |
| `browser_playbook(action: "migrate")` | 廃止。0.x の `services/` フォルダは検出しない。先に 1.0 の版で移行する |
| ブラウザの指定は `WIZ_BROWSER_ENGINE` だけ | `browser_do(browser: NAME)` でも指定できる |

## ブラウザ

内蔵は `chrome`・`chrome:windows`・`headless-shell` だけです。`WIZ_BROWSER_ENGINE` にはブラウザ名を指定するので、定義に旧名を付ければそのまま使えます。

| 1.0 | 2.0 |
| --- | --- |
| `lightpanda`・`obscura`・`cloudflare:chrome`・`cloudflare:kitesurf`・`docker:cloakbrowser`・`docker:kitesurf`・`docker` | `browsers.json` の定義。スキル `wiz-browser-setup` のひな型から作る |
| `WIZ_BROWSER_OBSCURA`・`WIZ_BROWSER_OBSCURA_ALLOW_PRIVATE` | 定義の `command` と `args` |
| `WIZ_BROWSER_*_IMAGE`・`WIZ_BROWSER_*_ARGS`・`WIZ_BROWSER_DOCKER_PORT`・`_CMD`・`_CDP_PATH` | 定義の `args` と `url` |
| `WIZ_BROWSER_*_URL`・`WIZ_BROWSER_CDP_URL` | `url` を書いた `remote` の定義 |
| CloakBrowser のライセンス席の空き待ち | 廃止 |

Chrome を使う場合に気づくかもしれない変化:

- HAR はどのブラウザでも記録できます。記録するのは http(s) と WebSocket の通信だけで、ブラウザが異常終了するとその接続の分は残りません。
- `chrome:windows` は、ネットワークのミラー化がないことを開始時に知らせなくなりました。起動に失敗するだけなので、`doctor --browser chrome:windows` で確かめてください。

## 環境変数とフォルダ

| 1.0 | 2.0 |
| --- | --- |
| `WEBHAND_*` | `WIZ_BROWSER_*` |
| `~/.webhand/`・`.webhand/` | 自分で `~/.wiz-browser/`・`.wiz-browser/` へ移す |
| `WIZ_BROWSER_KNOWLEDGE`・`WIZ_BROWSER_KNOWLEDGE_USE` | `WIZ_BROWSER_MEMORY`・`WIZ_BROWSER_MEMORY_USE` |
| `knowledge/` | `memory/` |

## スキル

公開前に `wiz-browser-add-browser` を入れていた場合、名前が `wiz-browser-setup` に変わりました。`wiz-browser-site` は新しいスキルです。どちらも `npx skills add sakamoto66/wiz-browser` で入ります。
