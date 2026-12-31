# 設定

[English](configuration.md) | 日本語

保存場所、セッションとログイン、環境変数、`doctor`、終了コード、ログをまとめます。

## 保存場所

| 範囲 | パス | 内容 |
| --- | --- | --- |
| ユーザー | `~/.wiz-browser/`（`WIZ_BROWSER_HOME` で変更） | `browsers.json`、`aux.json`、`playbooks/`、`playbooks-state/`、`memory/`、`runs/`（ログ）、`state/`（開いているセッション、保存プロファイル、保存ログイン） |
| プロジェクト | 作業ディレクトリから上にたどって最も近い `.wiz-browser/`。[探す範囲](browsers.ja.md#browsersjson-の場所) | Git で共有する `browsers.json` と `playbooks/`。Git の対象外にするプロジェクト分の `memory/` と `playbooks-state/` |

- 保存プロファイル、保存ログイン、実行ログは、プロジェクトには書きません。
- API キー（`TYPESAFE_API_KEY`）は環境変数からだけ読みます。保存せず、`.env` も読みません。
- 30日より古い実行フォルダは、セッションの開始時に1日1回まで消します（`WIZ_BROWSER_RUNS_KEEP_DAYS`）。対象は、名前が日時のフォルダだけです。

## セッションとログイン

| 始め方 | ログイン状態 | 閉じた後に残るもの | ブラウザ |
| --- | --- | --- | --- |
| 既定 | なし | なし | すべて |
| `profile: NAME` | そのプロファイルに保存した状態 | プロファイル | `chrome`・`chrome:windows` と、`profile` を定義した `local` のブラウザ |
| `auth: NAME` | 保存した Cookie と localStorage | 新しく残るものはない | すべて |

```text
# 保存プロファイル: 人が一度ログインし、窓を閉じる
browser_session(action: "profile_login", name: "work", url: "https://example.com/login")
browser_do(profile: "work", goal: "...", url: "https://example.com/")

# 保存ログイン: ログイン済みのセッションから保存し、どのブラウザでも使う
browser_session(action: "auth_save", session: "<session id>", name: "work")
browser_do(auth: "work", goal: "...", url: "https://example.com/")
```

- ログインした状態で見たページと、Vision を使ったときの画面の画像は、Jev（TypeSafe API）に送られます。`profile` や `auth` を使う前に、ユーザーに伝えてください。
- 資格情報は人が窓に直接入力します。wiz-browser は受け取らず、パスワード欄の値も読みません。
- `auth` は新しいセッションでだけ使え、`profile` とは併用できません。保存ログインはログインそのものです。表示、共有、コミットをしないでください。
- 普段使いの Chrome のプロファイルには接続しません。
- 保存プロファイルの場所は `~/.wiz-browser/state/profiles/`、Windows では `%LOCALAPPDATA%\wiz-browser\profiles\`、`browsers.json` のブラウザでは `~/.wiz-browser/state/browser-profiles/<ブラウザ名>/` です。開いているセッションが使用中のプロファイルは、`profile_delete` で削除できません。

### 複数のセッション

`browser_do` を `session` 省略かつ `url` または `playbook` 付きで呼ぶと、固有の ID を持つ新しいセッションを開いて返答の `session` で返します。以後の操作（同じセッション内での遷移・読み取り・操作・検証・調査・終了）ではその ID を渡してください。新規開始以外で `session` を省略するとエラーになります。明示的に `session` 名（英数字・`_`・`-` の1〜40文字）を付けることもできます。ブラウザ、状態、タブはセッションごとに分かれます。同じセッションへの呼び出しは1つずつ実行し、別プロセスがロック中のセッションは busy エラーになります。セッションは MCP サーバーと一緒に終わります。

## 補助モデル（`aux.json`）

補助 LLM（`aux_value`・`aux_extract`・停滞時のみの `aux_replan`・`aux_drilldown`）と補助 Vision（`aux_visual_read`）は既定で無効です。`~/.wiz-browser/aux.json` にモデルを定義します（リポジトリ側が外部送信を勝手に有効化できないようユーザーホームのみを読み込み、プロジェクトの `.wiz-browser/aux.json` は無視します。呼び出しごとに再読込します）。

優先順位は `browsers.json` と同じです：

- テキスト補助: `browser_do(aux)` → `WIZ_BROWSER_AUX` → `aux.json` の `default` → 無効
- 視覚補助: `browser_do(aux_vision)` → `WIZ_BROWSER_AUX_VISION` → `aux.json` の `default_vision` → 無効

`aux.json` に既定があっても、`"off"` を指定するとその呼び出し・プロセスでは無効にできます。`api_key`・`url`・`headers` の `${VAR}` と `${VAR:-default}` は通信直前だけ展開され、状態やログには書かれません。

```json
{
  "default": "luna",
  "default_vision": "luna",
  "models": {
    "luna": {
      "protocol": "openai-responses",
      "model": "gpt-6-luna",
      "api_key": "${OPENAI_API_KEY}",
      "reasoning": "medium",
      "vision": true
    },
    "claude-haiku": {
      "protocol": "anthropic",
      "model": "claude-haiku-4-5",
      "api_key": "${ANTHROPIC_API_KEY}",
      "max_tokens": 4096,
      "vision": true
    },
    "gemini-flash": {
      "protocol": "google",
      "model": "gemini-2.5-flash",
      "api_key": "${GEMINI_API_KEY}",
      "vision": true
    },
    "local-qwen": {
      "protocol": "openai-chat",
      "url": "http://127.0.0.1:11434/v1/chat/completions",
      "model": "qwen2.5:14b",
      "vision": false
    }
  }
}
```

- `protocol`（必須）: `"openai-responses"`・`"openai-chat"`・`"anthropic"`・`"google"` のいずれか。
- `model`（必須）: エンドポイントへ送るモデル ID（カスタム `google` `url` 内の `{model}` も置換します）。
- `api_key`・`url`・`headers`: 任意。`${VAR}` / `${VAR:-default}` の展開に対応。
- `reasoning`: 任意。`"low"`・`"medium"`・`"high"`。
- `max_tokens`・`timeout_ms`: 任意。正の整数（`timeout_ms` の既定は `45000`）。
- `vision`: 任意（既定 `false`）。`vision: true` のモデルだけを `default_vision`・`WIZ_BROWSER_AUX_VISION`・`aux_vision` に指定できます。

## 環境変数

| 変数 | 既定値 | 用途 |
| --- | --- | --- |
| `TYPESAFE_API_KEY` | *(`browser_do`、`visual:` 検証、`doctor --vision` で必須)* | Jev（TypeSafe API）のキー。環境変数のみから読み、`.env` からは読まない |
| `TYPESAFE_MODEL` | `jev-1.16.0` | TypeSafe API に送るモデル名 |
| `WIZ_BROWSER_PAGE_EXTRACT` | `1` | `0` で `browser_do` 完了時の自動ページ/表ファイル抽出（`page_extract`）を無効化 |
| `WIZ_BROWSER_AUX` | *(無効)* | `aux.json` のテキスト補助モデル名、または `off`（`browser_do(aux)` が優先） |
| `WIZ_BROWSER_AUX_VISION` | *(無効)* | `aux.json` の視覚補助モデル名（`vision: true`）、または `off`（`browser_do(aux_vision)` が優先） |
| `WIZ_BROWSER_HOME` | `~/.wiz-browser` | ユーザーデータ保存先（`playbooks/`, `playbooks-state/`, `memory/`, `runs/`, `state/`） |
| `WIZ_BROWSER_LOG` | `~/.wiz-browser/runs/<stamp>-<hex>/<name>.jsonl` | 実行ログ（JSONL）の出力先ファイルパスを上書き（既定は `runs/` 配下に実行ごとのフォルダを作成） |
| `WIZ_BROWSER_RUNS_KEEP_DAYS` | `30` | 新規 `browser_do` 時にこの日数より古いログフォルダを 1 日 1 回自動削除（`0` で無期限保持） |
| `WIZ_BROWSER_ENGINE` | `auto` | 既定のブラウザ名（内蔵または `browsers.json` の定義。[ブラウザ](browsers.ja.md)） |
| `WIZ_BROWSER_VIEWPORT` | `1280x720` | ビューポート指定 `WIDTHxHEIGHT`（`200..8192`。Playbook の `viewport` が優先） |
| `WIZ_BROWSER_MEMORY` | `1` | `0` でサイト記憶の記録・提示を無効化 |
| `WIZ_BROWSER_MEMORY_USE` | `1` | `0` で記録のみ続け、提示を停止（Vision の landmarks） |
| `WIZ_BROWSER_MEMORY_SITE` | 未設定 | ローカルのアドレス（loopback、プライベート IP、`file://`）のサイト記憶を、ポートによらずこの site id のキーにする。未設定なら、承認済みの Site Profile の id、なければ host:port。指定した場合はユーザー側、未指定ならプロジェクト側に保存 |
| `WIZ_BROWSER_PLAN_KNOWLEDGE` | `1` | `0` で停止時の返答（ホストへ）から `site_knowledge` を外す。Jev の facts はそのまま |
| `WIZ_BROWSER_REVIEW` | `1` | `0` で close の返答の `review` を省略 |
| `WIZ_BROWSER_SCREENSHOTS` | *(無効)* | `1`（または `screenshots: true`）で実行ログ横に PNG スクリーンショットを保存（`<log>-screenshots/`、Jev には送らない） |
| `WIZ_BROWSER_HAR` | *(無効)* | `1`（または `har: true`）で実行ログ横に HAR を記録（`<log>.har`。共有・コミット厳禁） |
| `WIZ_BROWSER_STARTUP_MS` | `15000` | ブラウザの起動を待つ時間（ms） |
| `WIZ_BROWSER_HEADLESS_SHELL` | *(自動検出)* | `chrome-headless-shell` バイナリの明示パス |

## CLI

CLI のコマンドは2つです。ブラウザの操作はすべて MCP ツールで行います。

| コマンド | 動き |
| --- | --- |
| `wiz-browser mcp` | MCP サーバーを stdio で起動する |
| `wiz-browser doctor` | Node.js、Chrome、`browsers.json`、`aux.json`、`TYPESAFE_API_KEY`、Playbook、ワークスペースを調べる |
| `wiz-browser doctor --vision` | 加えて、試験用の画像を1枚 Jev Vision に送る |
| `wiz-browser doctor --browser NAME` | そのブラウザを起動し、できることを試して停止する。Jev は呼ばない |
| `wiz-browser doctor --aux NAME` | `aux.json` のそのモデルを検証し、最小の疎通確認を送る |

`--json` は結果を JSON で出します。`[FAIL]` は準備ができていないことを示し、`fix:` の行が直し方です。`[WARN]` は知っておくべきことです。

### 終了コード

| コード | 意味 |
| --- | --- |
| `0` | `doctor`: 準備ができている |
| `1` | `doctor`: 準備ができていない。またはその他のエラー |
| `2` | 引数の誤り |

`4`〜`8` は、wiz-browser の内部と研究用のランナーだけが使います。MCP の返答には含まれません。

## ログ

セッションごとに JSONL を1つ、`~/.wiz-browser/runs/<日時>-<hex>/<名前>.jsonl` に書きます。読めるのは本人だけです。入力した値は残さず、ラベルと長さだけを残します。例外は録画（`record_start`）のログで、パスワードなどの秘密の欄を除き、人が入力した値も残ります。

| `type` | 内容 |
| --- | --- |
| `run_start` | ゴール、マスク済み開始 URL、タスク名、Playbook、安全モード |
| `host_input` / `host_reply` | `browser_do` の呼び出しごとにホストが渡した指示（ページを開いたときの `url`、`playbook`、値・引数・ファイルのラベル、`checkpoints`、`allow_controls`、`note`、`human_done`、`restart`）と、呼び出しの終わり方（`outcome`、`detail`、`actions`）。2文字以上の値が文中にあれば `{ラベル}` に置き換える |
| `page` | 開始時および画面変化後の領域サマリ（件数のみ、本文なし） |
| `call` | Jev 呼び出しごとのトークン数とレイテンシ（`provider`: `"typesafe"`） |
| `step` / `step_result` | 実行操作、領域、入力値のラベルと `text_chars`（入力本文なし）、`decided_by`、確信度、`page_changed` |
| `into_view` / `not_visible` / `stale` / `decision_dropped` | 要素へのスクロール、見つからない選択、鮮度切れ拒否（`changed` 箇所）、再取得による破棄 |
| `zone_route` | 利用可能な操作が 34 件超のときの Layer 2 Stage-1 ゾーンルーティング（`total_usable`・`selected`・`routed`・`top_zones`） |
| `perceive` | Layer 2 並列知覚の要約（`goal_done`・`has_blocker`・`candidates`・`top_key`・`top_score`・`margin`） |
| `fast_path` | Layer 3a 決定論 Fast-Path の適用（`rule`・任意の `outcome`） |
| `auto_scan` | Layer 3a 0-Jev 一覧・セクション走査（`mode`: `lowest_price`・`collect`・`reviews`・`orders`、`rows`・`pages`・`scrolls`・`matched`） |
| `find` | 長いページの検索スクロール（`rows`、`by`: `words` か `jev`、`target`） |
| `blur_revert` | Layer 1 の `fill` 後 `blur` 検証で入力値が戻ったことを検知（`label`・`reverted_to`） |
| `vision_fallback` | Jev Vision フォールバックの `attempt`・`visible`・`confidence`・`found` |
| `vision_barred` | `attempt`・`target`: Vision フォールバックが、もう押さない操作（サインインの壁へ進んだもの、または goal の回数だけ押したもの）を指したので、何も押さなかった |
| `needs_value` / `decline` / `dead_end` | 値不足の返却、妨害ダイアログの辞退、行き止まりからの復帰 |
| `record_start` / `record_end` | 録画の開始と終了 |
| `stuck_tabs_closed` / `page_closed` | 読み込まれないタブの終了、ページが自分で閉じた記録 |
| `read_only_refused` | `read_only` による拒否 |
| `drilldown_link` / `drilldown_link_limit` / `drilldown_fields` / `drilldown_end` | 一覧→詳細巡回の判定とサマリ |
| `screenshot` / `screenshot_failed` | `WIZ_BROWSER_SCREENSHOTS=1`・`screenshots: true` 時のみ `<log>-screenshots/` への PNG 保存とマスク済み URL |
| `page_check` / `page_check_failed` | HTTP ステータス、タイトル（先頭 120 文字）、ボット検知マーカー（`cloudflare`、`recaptcha`、`hcaptcha` など）、可視テキスト長 |
| `jev_failed` / `error` | Jev 診断または実行時エラー |
| `run_end` | 最終 `status`、`reason`、`attempts`、`actions`、`decisions`、`verified`（研究ラッパー以外は `null`） |

`har: true` は、閉じるときに `<log>.har` を書きます。記録するのは http(s) と WebSocket の通信で、ブラウザが異常終了するとその接続の分は残りません。Cookie や本文を含むので、共有もコミットもしないでください。`screenshots: true` は PNG を `<log>-screenshots/` に書きます。Jev には送りません。
