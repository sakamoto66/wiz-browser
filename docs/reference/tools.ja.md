# ツール

[English](tools.md) | 日本語

6つの MCP ツールの入力、動き、返答をまとめます。各ツールの正確な入力スキーマは MCP クライアントに表示されるもので、このページはその説明です。仕事別の使い方は[利用ガイド](../guide/usage.ja.md)を参照してください。

## 一覧

| ツール | 用途 |
| --- | --- |
| [`browser_do`](#browser_do) | 4層 Jev＋決定論エンジンで、1回の呼び出しから即座に目的まで実行する |
| [`browser_read`](#browser_read) | ページを読む。概要、要素、抽出、一覧から詳細、視覚の質問 |
| [`browser_verify`](#browser_verify) | 期待どおりかを確かめる。Playbook の検査で回帰も見る |
| [`browser_inspect`](#browser_inspect) | タブ、コンソール、ネットワーク、ダウンロード |
| [`browser_playbook`](#browser_playbook) | サイトプロファイル、Playbook、録画、サイト記憶 |
| [`browser_session`](#browser_session) | セッションの終了と一覧、保存プロファイル、保存ログイン |

`browser_do` で `session` を省略して `url` または `playbook` を渡すと新しいセッションを開き、返答の `session` で ID を返します。継続・遷移・`read`/`verify`/`inspect`/`close`/`auth_save`/`save(from_session)` ではその `session` ID が必須で、省略するとエラーになります。別プロセスがロック中の名前を明示すると busy エラーです。[セッションとログイン](configuration.ja.md#セッションとログイン)を参照してください。

### 役割分担

| 担当 | 役割 |
| --- | --- |
| ホストエージェント（コーディングエージェント） | `goal`、開始 `url`（または `playbook`）、`values`、`checks` を渡す。実サービスの変更をユーザーに確認する。`needs_value` / `stuck` / `needs_human` 時に介入し、結果を確かめてセッションを閉じる |
| Jev（TypeSafe API、Layer 2） | 1回の並列呼び出しで `goal_done`・`has_blocker`・候補別 `score`（0〜4）・入力値の番号を選ぶ（操作候補が 34 件超のときは 2 段階ゾーンルーティングも実行）。画面の JPEG に対して `locateBox` / `askVisual` / `verifyVisualClaims` に答える |
| 代理ホストの LLM（Layer 4、任意） | `hostless: true` の呼び出しで、ホストエージェントと同じツールを使って代わりを務める OpenAI 互換の LLM。password 欄以外の不足値を入れ、次の一手を書き、`extracted` を返す。[`hostless.toml`](configuration.ja.md#ホストなしの呼び出しhostlesstoml) で設定する。ほかの呼び出しでは使わず、ホストエージェントに制御を返す |
| wiz-browser（Layer 1・3） | 決定論 DOM 事前事実（`StepFacts`）、差分、9 ゾーン候補選定、入力後 `blur` 検証、0-Jev の Fast-Path・一覧/セクション走査、Arbiter、鮮度確認、`read_only`、`allow_domains` を担う |

## `browser_do`

### 呼び出しの流れ

1. **1回の呼び出し**: `goal` と `url`（または `playbook`）、必要に応じて `values`・`files`・`checks`・`close: true` を渡します。wiz-browser がセッションとページを開き、一致する承認済み Playbook の facts と手順を注入して即座に実行を始めます。
2. **停止したら**（`needs_value`・`needs_human`・`stuck`・`escalate`・`blocked`・`budget` で止まった場合）: `session` と変えるものだけ（`values`・`files`・`note`・`human_done`・`restart`・更新した `checks`）を渡して呼び直します。
3. **終わり**: `close: true` なら `done` になった時点で自動的に閉じます。それ以外は `browser_session` で閉じます。

```text
browser_do(
  goal: "2名のプランを安い順に表示する",
  url: "https://example.com/plans",
  values: { "人数": "2" },
  checks: ["field:人数=2"],
  close: true
)
→ status: "done", actions: [...], closed: true
```

### 入力

| 入力 | 意味 |
| --- | --- |
| `goal` | 到達したい状態。画面で見える状態で終える。新しいセッションでは必須（`playbook` があれば省略可） |
| `url` | 開くページ。新しいセッションでは必須（Playbook に `start_url` があれば省略可）。2回目以降は別のページを開く |
| `checks` | 任意の DOM [期待の書式](#期待の書式) または `visual:...` 検証。`done` を返す前に確認する |
| `values` | Jev が入力してよい文字列。キーは入力欄のラベル。目的が設定する数値欄や `needs_value` が示した欄も含める。同じラベルは上書き |
| `files` | Jev がアップロードしてよいファイル。キーは入力欄のラベル。[ファイル](#ファイル)を参照 |
| `note` | 続きの実行へのヒント（`stuck`・`escalate`・`restart` で使う） |
| `lesson` | サイトについての事実。ユーザーが承認するまでは[候補](playbooks.ja.md#教訓の候補)として残るだけ |
| `human_done` | `needs_human` で頼まれた操作を人が終えた |
| `restart` | `start_url` から新しい試行を始める（1セッション最大3試行） |
| `close` | `done` ならセッションを自動的に閉じ、サイト記憶を確定する |
| `hostless` | 実験的。呼び出しごとに指定する（既定は `false`）。ホストの代わりに Helper LLM が不足値の補完・再計画・`extracted` の抽出を行う。パスワード以外のページ本文を Helper LLM に送る。API キーがなければ拒否する |
| `playbook`・`params`・`allow_draft` | 指定した [Playbook](playbooks.ja.md) を使う |
| `mode`・`allow_controls` | `read_only` は何かを変えうる操作を拒否する。`allow_controls` はユーザーが承認したボタン名 |
| `allow_domains` | ページを読み込んでよいホスト。[許可ドメイン](browsers.ja.md#許可ドメイン)を参照 |
| `session`・`profile`・`auth`・`headed`・`browser` | セッションの指定と始め方。[セッションとログイン](configuration.ja.md#セッションとログイン)と[ブラウザ](browsers.ja.md)を参照 |
| `download_dir`・`screenshots`・`har` | 保存するもの。[ファイル](#ファイル)と[ログ](configuration.ja.md#ログ)を参照 |

### ステータス

| ステータス | 意味 | 次にすること |
| --- | --- | --- |
| `done` | 目的達成と判断された（`checks` 指定時はすべて合格） | 必要なら結果を確かめ、閉じる（`close: true` 以外） |
| `needs_value` | `values` にも Layer 4 Helper にも合わない入力欄がある | `values` に足す。分からなければユーザーに聞く |
| `needs_human` | サインイン障壁、確認コード、CAPTCHA | `headed: true` の窓で人が操作し、その後 `human_done: true` |
| `escalate` | 目的にない手順や確認に Jev が出会った | `needs.why` を読んで計画を見直すか、`note` で補う |
| `stuck` | 進んでいない。[止まる条件](#止まる条件)を参照 | `note` や `values` を足す、または `restart: true` |
| `blocked` | 先に進む操作が画面にない（解消できないダイアログなど） | 別の `url` や `restart` でやり直す。または `blocked` で閉じる |
| `read_only` | `read_only` が操作を拒否した | 報告する。またはユーザーの承認を得て `allow_controls` に入れる |
| `uncertain` | 変更が起きたかどうか分からない（`MutationUncertain`） | **繰り返さない。** 画面を確かめ、`abandoned` で閉じて報告する |
| `budget` | この試行で30操作、60回の判断、または180秒に達した | `restart: true`、または `budget` で閉じる |
| `jev_failed` | Jev から使える答えがなかった。何も実行していない | 呼び直す |
| `error` | 対応するステータスがない結果 | `needs.why` を読んで閉じる |

`checks` なしの `done` はモデル／Arbiter の申告であり、証拠ではありません。呼び出しの失敗（引数の誤り、ブラウザの切断など）は、ステータスではなく MCP のエラーになります。

返答にはほかに、`actions`（この呼び出しで行った操作）、ページの `text` と `elements`（`done` のときは省略）、`extracted`（`hostless` の呼び出しで取得・レビュー・注文ゴールで Layer 4 `extractStructured` が抽出した配列）、`delta`（前回からの変化。変わっていない本文は再送しない）、`matched_playbook`・`matched_site`、停止後の `site_knowledge`（現在ページの承認済み facts）が入ります。

### 止まる条件

30操作／60判断／180秒の上限に達したときのほか、次の場合に（設定時は Layer 4 の停滞診断・再計画、および該当時は Vision フォールバックを試みた上で）`stuck` で止まります。

- 直近の回復／回答以降、3回続けて操作しても画面が変わらない。または、スクロール、クリック、ホバーが6手にわたり往復している
- 同じ `hover`、`scroll`、`scroll_element` が画面変化なしで2回連続した
- 不可視要素（canvas / frame）がある画面で、必要な要素が2回連続で提示されなかった
- Policy Arbiter の下で下限スコア（`0.5`）以上の候補がなかった
- インライン `checks` の検証（`verifyChecks`）が2回拒否した後の3回目に達した

### 操作前のガード

| ガード | 拒否・防止するもの |
| --- | --- |
| 鮮度 | 読み取った後にページが変わった場合の、すべての操作（`StalePage`） |
| `read_only` | `GET` 以外のフォーム送信、アップロード、フォーム外のボタン、未承認の視覚クリック（`click_box`）。Fast-Path と決定論スキャナ内でも適用 |
| `blur` 検証 | `fill` 直後に通常の text/number/tel 入力欄からフォーカスを外し（combobox / autocomplete 欄はスキップ）再観測。ページ側で値が戻されたら登録し、Arbiter が再入力を避ける |
| Arbiter 減点 | ゴールが許していない破壊的・ログイン操作、送信禁止時の送信ボタン、数値目標（`°C`・`kg`・人数・数量・写真番号）や未送信検索が残る状態での確定ボタン、同一状態での無変化操作の繰り返しを強く減点する |
| サインイン障壁 | 厳密なサインイン障壁を検知した際、goal に無関係な別の用事もあるかを Jev に聞く。あれば `start_url` へ戻り、サインインの壁へ進んだ操作は使わずに続ける。完了は goal の残りの部分で判定し、詳細にサインインしなかったページを書く。なければ `NEEDS_HUMAN` で停止する |

### Vision への切り替え

通常の操作は DOM 構造だけで進み、画像は送りません。ページに不可視 canvas があり DOM 候補スコアが低い（`< 2.2`）とき、または `stuck` で止まる直前に、画面の JPEG を1枚 Jev Vision（`locateBox`）に送って位置を探します（同じ URL で最大2回）。返された `box` 中心の DOM 要素を `inspectPoint` で調べてからクリックするため、`read_only` は守られます。ホスト LLM に画像は届きません。

## `browser_read`

ページを変えずに読みます。

| `mode` | 返すもの | 入力 |
| --- | --- | --- |
| `summary`（既定） | 本文（4,000文字まで）と領域 | `read_kinds` |
| `elements` | 画面内の要素。番号付き | `query`、`all`（画面外も含める） |
| `extract` | コードがページから写したデータ。`COMPLETE` か `PARTIAL` と取得元 | `kind`（`table`・`list`・`link`・`fields`・`text`）、`within`、`columns`、`table`、`rows`（`raw`・`data`）、`expect_count`、`format`（`json`・`table`・`csv`・`markdown`）、`out` |
| `drilldown` | 一致した一覧の行ごとに、詳細ページの項目（ファイルに保存） | `match`、`link_text`、`fields`、`max_items`（既定20、最大100）、`more`、`within`、`columns`、`table`、`rows`、`out` |
| `visual` | 画面に見えるものについての Jev Vision の答え | `question`、`choices` |

`drilldown` は同じオリジン（またはセッションの許可ドメイン）の詳細ページだけを `GET` で開き、最後に一覧へ戻ります。`more` がなければ、`max_items` まで一覧の次ページのリンクを `GET` でたどります。追加読み込みのボタンは押しません。一覧の残りがあるときは `notes` で知らせます。`match` は一覧の行の文字だけを使って Jev `scoreNoul` で並列判定し、詳細ページは見ません。`link_text` がないときは、サイドの列（メニューや関連一覧）の行を除きます。`fields` が取るのは項目名と値の組です。詳細ページの表も常に読むので、注文の明細のような複数列の表の値も取れます。行は返り値に直接入りません。表の1行を1行（その項目の一覧の行と URL 付き）にしたタブ区切りで、本人だけが読める一時フォルダのファイルに書き出し、セッションを閉じると削除します。強制終了で残ったフォルダは、最後の書き込みから1日たつと、後のセッションがフォルダを作るときに削除します。返るのは `file`、`columns`、`lines`、`preview`（先頭の約2,000文字までの行。全行が入ったときは `notes` で知らせます）です。`out` はファイル名の指定で、名前の部分だけを使います。`read_kinds` はページ全体の読み取りを足します。[観測の範囲](#観測の範囲)を参照してください。

`summary` がページの一部を省いたときは `hint` で知らせます。`extract` はスクロールせずにページ全体を読みます。

## `browser_verify`

`checks` を渡すか、`playbook`（と `params`）でその検査を実行します。`read_whole: true` は画面の外の文字も見ます。`production: true` は、`read_only` でない Playbook を拒否します。

### 期待の書式

| 書式 | 合格の条件 |
| --- | --- |
| `text:文字` | その文字がページにある |
| `no-text:文字` | その文字がページになく、ページ全体を見ている |
| `field:ラベル=値` | 入力欄の値が完全に一致する。`=` の前後の空白は値に含めない。 |
| `checked:ラベル=true` | チェックボックスやラジオがその状態（`true`・`false`） |
| `count:ロール=N` | そのロールの要素がちょうど N 個で、ページ全体を見ている |
| `url:URL`、`url:/path` | アドレス、またはパスだけが一致する。`:` の後ろの空白は無視する |
| `title:タイトル` | タイトルが一致する。`:` の後ろの空白は無視する |
| `visual:主張` | 画面の JPEG を見た Jev Vision が真と判定する |

ページの一部を見ていないなど、判定できなかった検査は `FAIL` ではなく `INCONCLUSIVE` です。

### 結果

- `checks` の場合: `ACCEPT`、`REJECT`（`FAIL` が1つ以上）、`NOT CONFIRMED`。
- `playbook` の場合: `NO REGRESSION`、`REGRESSION`、`NOT CONFIRMED`。検査ごとに前回と比べ、`PASS`、`NEW FAIL`、`STILL FAILING`、`RECOVERED`、`INCONCLUSIVE`、間に Playbook を編集していれば `CHANGED` になります。前から失敗している検査は、新しい回帰には数えません。

## `browser_inspect`

| `what` | 返すもの |
| --- | --- |
| `tabs` | 開いているタブ。`tab_action` は `list`・`switch`・`new`・`close`。`tab_index` と `url` を使う |
| `console` | 最近のコンソールのメッセージとエラー（100件まで）。`filter` で絞る |
| `network` | 最近の通信と失敗（100件まで）。`filter` で絞る |
| `downloads` | このセッションで保存したファイル |

## `browser_playbook`

| `action` | 動き | 主な入力 |
| --- | --- | --- |
| `list`・`get` | Playbook、サイトプロファイル、記憶のあるサイトを表示する | `id`、`kind` |
| `save` | セッション、ログ、または渡した内容から `draft` を書く | `id`、`kind: "site"`、`scope`、`from_session`、`from_log`、[ファイルのキー](playbooks.ja.md#playbook-のファイル) |
| `approve` | 下書きを `approved` に、または教訓の候補を facts にする | `id`、`kind`。または `url` と `lesson` |
| `record_start`・`record_stop` | 人の実演を録画する | `id`、`url`、`profile` |
| `record` | 同じことを1回で行い、窓が閉じるまで待つ | `id`、`url`、`save` |
| `memory` | サイト記憶を表示・消去する。教訓の候補を足す・却下する | `host`、`clear`、`url`、`lesson` |
| `runs` | 直近5回の実行を要約する。呼び出し回数、Jev の利用量、停止、計画の直し | `id` か `host` |

[Playbook とサイト記憶](playbooks.ja.md)を参照してください。

## `browser_session`

| `action` | 動き |
| --- | --- |
| `close` | セッションとブラウザを終える。`status` は `done`（既定）・`blocked`・`budget`・`error`・`abandoned`。ほかに `reason`、`lesson` |
| `list` | 開いているセッション |
| `profile_login`・`profile_list`・`profile_delete` | 保存プロファイル |
| `auth_save`・`auth_list`・`auth_delete` | 保存ログイン |

閉じても、ページのボタンは押しません。開いたセッションは必ず閉じてください。返答の `review` は、実行で分かったことを残すための材料です。[実行後の振り返り](playbooks.ja.md#実行後の振り返り)を参照してください。

## 観測の範囲

1回の観測には、見えている文字6,000字、操作250件（画面外は近い順に200件まで）、`main/form:Reservation` や `nav#2` のような領域40個までが入ります。

- `browser_do` の内部では、Layer 1 がステップごとに最大 34 件の候補を選定します（利用可能な候補が 34 件を超える場合は、9 ゾーンに対する 2 段階 Jev ゾーンルーティングを行います）。
- Playbook の `focus` の領域は、ページ全体の文字を含めて先に出ます。`skip` の領域は要約にだけ出て、その操作は選択の対象になりません。画面外の操作も対象ですが、上限があります。鮮度の確認は、`focus`・`skip` に関係なく同じです。
- `read_kinds` は、ページ全体の読み取りを12,000字まで足します。種類は `outline`・`text`・`table`・`list`・`link`・`control`・`media` で、`none` は無効にします。入力欄の値は含みません。

## 自動走査

Layer 3 は、ページとゴールが条件に合う場合に 0-Jev で自動的に決定論走査を行います。

- **一覧全体走査（`auto-scan`）**: 最安の項目を選ぶゴール（ほかの条件がないもの）か、条件に合う項目をすべて集めて回答を送るゴールかは、Jev が goal を読んで判断します（そういう一覧のあるページで、1 回の実行につき 1 回）。goal の言い回しには依存しません。ただし送信を禁じる goal では走査せず、空の回答は送りません。対象は静的テーブル・ARIA テーブル・カード・仮想スクロールリスト・無限スクロール・`Show more` / `Load more`・`Next page` ページネーション（最大 15 ページ）を走査します。すべてのスクロールとクリックは `observe` → `readOnly` 確認 → `fresh` → `act` を通ります。Layer 4 Helper が設定されていれば、定型外の一覧フィルタ条件にも `extractStructured` へフォールバックできます。
- **ページ送り付きセクション走査（`paginated-section`）**: ページ送り付きのカスタマーレビュー（星評価の CSS `%` 表記を `X.X/5 stars` へ数値化）や注文履歴テーブル（複数ページ走査後に 1 ページ目へ戻る）を `observe` → `readOnly` 確認 → `fresh` → `act` で走査し、証拠として収集します。

## タブ

複数のタブが開くと、Layer 3a が新しいタブへ自動で切り替え、既存のタブ間も Jev が切り替えることがあります。セッションは今のタブを覚えています。新しいタブの読み込みは最大5秒待ちます。読み込まれないタブが接続を30秒止めたときは、そのタブを閉じて1回だけ接続し直します。タブのタイトルはページの文字なので、データとして扱ってください。

## ファイル

- **アップロード**: `browser_do(files)`。作業ディレクトリの中のファイルだけが使え、秘密らしい名前（`.env*`、`id_rsa`、`*.pem`、`*.key`、`credentials*`、`secrets.json`）は拒否します。Jev に見えるのはラベルだけで、パスは見えません。
- **ダウンロード**: `browser_do(download_dir)`。同じ名前があれば ` (1)` を付けます。`remote` のブラウザには [`remote_tmp_dir`](browsers.ja.md#remote-のブラウザからのダウンロード) が必要です。
- `browsers.json` のブラウザでできるかどうかは、ブラウザによります。`wiz-browser doctor --browser NAME` で試せます。
