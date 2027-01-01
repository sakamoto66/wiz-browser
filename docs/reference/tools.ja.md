# ツール

[English](tools.md) | 日本語

4つの MCP ツールの入力、動き、返答をまとめます。各ツールの正確な入力スキーマは MCP クライアントに表示されるもので、このページはその説明です。仕事別の使い方は[利用ガイド](../guide/usage.ja.md)を参照してください。

## 一覧

| ツール | 用途 |
| --- | --- |
| [`browser_do`](#browser_do) | 3層 Jev＋決定論エンジンで、1回の呼び出しから即座に目的まで実行する（`checkpoints`・`stop_if`・`phases`・自動詳細巡回・表/長文抽出・Jev Vision 内蔵） |
| [`browser_verify`](#browser_verify) | 統一条件式（DOM・テレメトリ・ダウンロード・`visual:`・`aux:`・`aux-visual:`）で検証する。Playbook の検査で回帰も見る |
| [`browser_playbook`](#browser_playbook) | サイトプロファイル、Playbook、録画、削除、一括実行、サイト記憶 |
| [`browser_session`](#browser_session) | セッションの終了と一覧、ローカル診断ログ `diagnostics`、保存プロファイル、保存ログイン |

`browser_do` で `session` を省略して `url` または `playbook` を渡すと新しいセッションを開き、返答の `session` で ID を返します。継続・遷移・`verify`/`diagnostics`/`close`/`auth_save`/`save(from_session)` ではその `session` ID が必須で、省略するとエラーになります。別プロセスがロック中の名前を明示すると busy エラーです。同じセッションへの呼び出しは、届いた順に1つずつ実行します。`browser_do` の実行中に送った `browser_verify` や `save(from_session)` は、その終わりを待ちます。外から送った close は、先に送った呼び出しを実行してから閉じ、後に送った呼び出しは拒否します。実行中の `browser_do` がセッションを閉じると（`close: true`）、待っていた呼び出しはエラーになります。[セッションとログイン](configuration.ja.md#セッションとログイン)を参照してください。

### 役割分担

| 担当 | 役割 |
| --- | --- |
| ホストエージェント（コーディングエージェント） | `goal`、開始 `url`（または `playbook`）、`values`、`checkpoints` を渡す。実サービスの変更をユーザーに確認する。`needs_value` / `stuck` / `needs_human` 時に介入し、結果を確かめてセッションを閉じる |
| Jev（TypeSafe API、Layer 2） | 1回の並列呼び出しで `goal_done`・`has_blocker`・候補別 `score`（0〜4）・入力値の番号を選ぶ（操作候補が 34 件超のときは 2 段階ゾーンルーティングも実行）。画面の JPEG に対して `locateBox` / `askVisual` / `verifyVisualClaims` に答える |
| wiz-browser（Layer 1・3） | 決定論 DOM 事前事実（`StepFacts`）、差分、9 ゾーン候補選定、入力後 `blur` 検証、0-Jev の Fast-Path・一覧/セクション走査、Arbiter、鮮度確認、`read_only`、`allow_domains` を担う |

## `browser_do`

### 呼び出しの流れ

1. **1回の呼び出し**: `goal` と `url`（または `playbook`）、必要に応じて `values`・`files`・`checkpoints`・`close: true` を渡します。wiz-browser がセッションとページを開き、一致する承認済み Playbook の facts と手順を注入して即座に実行を始めます。
2. **停止したら**（`needs_value`・`needs_human`・`stuck`・`escalate`・`blocked`・`budget` で止まった場合）: `session` と変えるものだけ（`values`・`files`・`note`・`human_done`・`restart`・更新した `checkpoints`）を渡して呼び直します。もう一度渡した `checkpoints`・`stop_if`・`phases` は前のものと置き換わり、空の `checkpoints` や `stop_if` は前のものを取り消します。
3. **終わり**: `close: true` なら `done` になった時点で自動的に閉じます。それ以外は `browser_session` で閉じます。

```text
browser_do(
  goal: "2名のプランを安い順に表示する",
  url: "https://example.com/plans",
  values: { "人数": "2" },
  checkpoints: [{ expect: ["field:人数=2"] }],
  close: true
)
→ status: "done", actions: [...], closed: true
```

### 入力

| 入力 | 意味 |
| --- | --- |
| `goal` | 到達したい状態。画面で見える状態で終える。新しいセッションでは必須（`playbook` があれば省略可） |
| `url` | 開くページ。新しいセッションでは必須（Playbook に `start_url` があれば省略可）。既存セッションや `restart: true` 指定時は、その URL へ直接遷移する |
| `stop_if` | 毎観測で評価する決定論停止ガード（要素間 OR、`when` 内 AND。`visual:`/`aux:`/`aux-visual:` 不可） |
| `checkpoints` | 最後に確かめる条件と、NG の時の対応（`[{ expect, on_fail?, reason? }]`）。`on_fail` は `continue_work`（既定。Jev が作業を続け、最大2回確かめ直す。確定ボタンを押した後は停止する）、`stop`（`check_failed`）、`human`（`needs_human`）、`warn`（続けて最後に `check_failed`）。`reason` は NG の時に返す文 |
| `phases` | 1コール内の多段階実行（`[{ id?, goal, checkpoints?, stop_if?, wait_ms? }]`）。フェーズの `on_fail` の既定は `stop` |
| `wait_ms` | 非同期描画向けの読み取り専用ポーリング上限（`0`〜`10000` ms。操作は再実行しない） |
| `resume_stop` | `action = "stop"` で停止した後に次ステップへ進む再開指定 |
| `values` | Jev が入力してよい文字列。キーは入力欄のラベル。目的が設定する数値欄や `needs_value` が示した欄も含める。同じラベルは上書き |
| `files` | Jev がアップロードしてよいファイル。キーは入力欄のラベル。[ファイル](#ファイル)を参照 |
| `note` | 続きの実行へのヒント（`stuck`・`escalate`・`restart` で使う） |
| `lesson` | サイトについての事実。ユーザーが承認するまでは[候補](playbooks.ja.md#教訓の候補)として残るだけ |
| `human_done` | `needs_human` で頼まれた操作を人が終えた |
| `restart` | `url` 指定時はその URL、省略時は `start_url` から新しい試行を始める（1セッション最大3試行） |
| `close` | `done` ならセッションを自動的に閉じる。サイト記憶で「うまくいった操作」と数えるのは、最後のチェックポイントが合格したときだけ |
| `playbook`・`params`・`allow_draft` | 指定した [Playbook](playbooks.ja.md) を使う |
| `mode`・`allow_controls` | `read_only` は何かを変えうる操作を拒否する。`allow_controls` はユーザーが承認したボタン名 |
| `allow_domains` | ページを読み込んでよいホスト。[許可ドメイン](browsers.ja.md#許可ドメイン)を参照 |
| `session`・`profile`・`auth`・`headed`・`browser` | セッションの指定と始め方。[セッションとログイン](configuration.ja.md#セッションとログイン)と[ブラウザ](browsers.ja.md)を参照 |
| `aux`・`aux_vision` | 任意の補助 LLM / 視覚補助モデル名（`aux.json` の名前）、または今回だけ無効化する `"off"`。[補助モデル](configuration.ja.md#補助モデルauxjson)を参照 |
| `download_dir`・`screenshots`・`har` | 保存するもの。[ファイル](#ファイル)と[ログ](configuration.ja.md#ログ)を参照 |

開いているセッションでは、`playbook`・`params`・`mode`・`browser`・`headed`・`profile`・`auth`・`har`・`download_dir` は最初の呼び出しと同じ値なら渡せます。違う値はブラウザに触る前にエラーになるので、閉じて新しいセッションを始めます。Playbook のセッションでは、`goal` の変更と、`params` と同じ名前の `values`・`files` の書き換え、すでに値を持つ手順の欄への `values`・`files` の指定も同じです（ただし直前の呼び出しがその欄で止まった場合は訂正できます。止まった場合とは、`needs_value` で止まったときと、数値の不一致で `escalate` になったときです）。欄を訂正すると、訂正後の値で Playbook を展開し直すので、手順・確認条件・停止条件・メモも新しい値で作り直されます。手順の進み具合と、続きの呼び出しで足したものはそのまま残ります。以前の版の wiz-browser で開いたセッションは続けられません。

### ステータス

| ステータス | 意味 | 次にすること |
| --- | --- | --- |
| `done` | 目的達成と判断された（`checkpoints` 指定時はすべて合格。`warn` が NG なら `check_failed`） | 必要なら結果を確かめ、閉じる（`close: true` 以外） |
| `stopped` | `stop_if` または `action = "stop"` により意図的に停止した | `stopped_by` を報告するか、`resume_stop: true` で次へ進む |
| `check_failed` | 厳格アサート、または上限に達した完了ゲートが失敗した | 変更ステップを盲目的に再実行せず、報告または `restart: true` |
| `check_inconclusive` | 厳格アサート・ガード・分岐条件が `INCONCLUSIVE` になった | 画面や設定を確認して報告する |
| `needs_value` | `values` にない値が必要な欄がある | `values` に足す。分からなければユーザーに聞く |
| `needs_human` | サインイン障壁、確認コード、CAPTCHA | `headed: true` の窓で人が操作し（窓のないセッションなら、新しいセッションを `headed: true` で始める）、その後 `human_done: true` |
| `escalate` | ホストエージェントへ判断を委ねた | `needs.why` を読み、同じセッションで続ける |
| `stuck` | 進んでいない。[止まる条件](#止まる条件)を参照 | `note` や `values` を足す、または `restart: true` |
| `blocked` | 先に進む操作が画面にない（解消できないダイアログなど） | 別の `url` や `restart` でやり直す。または `blocked` で閉じる |
| `read_only` | `read_only` が操作を拒否した | 報告する。またはユーザーの承認を得て `allow_controls` に入れる |
| `uncertain` | 変更が起きたかどうか分からない（`MutationUncertain`） | **繰り返さない。** 画面を確かめ、`abandoned` で閉じて報告する。`restart: true` なしでは続けられない。`restart: true` は、変更が起きていないか、繰り返しても安全なときだけ使う |
| `budget` | この試行で30操作か60回の判断、またはこの呼び出しで180秒に達した | `restart: true`、または `budget` で閉じる |
| `jev_failed` | Jev から使える答えがなかった。何も実行していない | 呼び直す |
| `error` | 対応するステータスがない結果 | `needs.why` を読んで閉じる |

`checkpoints` なしの `done` はモデル／Arbiter の申告であり、証拠ではありません。最後のチェックポイントがない Playbook の実行は、`unconfirmed` に完了は未確認と示します。呼び出しの失敗（引数の誤り、ブラウザの切断など）は、ステータスではなく MCP のエラーになります。その呼び出しで開いた新しいセッションが残っているときは、エラーに `session` が入るので、閉じるか、続きに使ってください。

返答にはほかに、`actions`（この呼び出しで行った操作）、ページの `text`（オプトイン補助 LLM が走査・抽出・視覚回答を生成した場合は `extracted`）と `elements`（`done` のときは省略）、`delta`（このセッションの前回の呼び出しからの変化。変わらない本文は省く）、`drilldown`（自動一覧→詳細巡回時の TSV ファイルパスと先頭プレビュー）、`visual`（視覚 Yes/No 質問への Jev Vision 回答）、`page_extract`（長文省略時・表あり完了時の全文/Markdown 表ファイルとプレビュー）、`matched_playbook` / `matched_site`、停止後は `site_knowledge`（今の URL に合う承認済みの事実）が入ります。

### 止まる条件

上限（試行ごとに30操作か60判断、呼び出しごとに180秒）に達したときのほか、次の場合に（該当時は Vision フォールバックを試みた上で）`stuck` で止まります。

- 直近の回復／回答以降、3回続けて操作しても画面が変わらない。スクロールや同一操作が6手にわたり反復している。または、2操作の交互往復（トグル開閉など）が4手（2往復）続いた
- 同じ `<select>` を低確信（`< 0.4`）で3回連続選び直した。または、フォーム進捗のない低確信操作（`< 0.5`）が5回連続した
- 同じ `hover`、`scroll`、`scroll_element` が画面変化なしで2回連続した
- 不可視要素（canvas / frame）がある画面で、必要な要素が2回連続で提示されなかった
- Policy Arbiter の下で各リスク階層の下限スコア（Tier 0 閲覧/移動: `1.0`、Tier 1 ローカル入力: `0.8`、Tier 2 変更操作: `1.5`）以上の候補がなかった

`continue_work` のチェックポイントが3回目の完了申告でも NG のときは `check_failed`（または `check_inconclusive`）で止まり、不確かな変更操作や未許可の外部リンク遷移が保留されたときは `escalate` で止まります。

### 操作前のガード

| ガード | 拒否・防止するもの |
| --- | --- |
| 鮮度 | 読み取った後にページが変わった場合の、すべての操作（`StalePage`） |
| `read_only` | `GET` 以外のフォーム送信、アップロード、フォーム外の未知ボタン（明示的なページ送りや閲覧フィルタ開閉を除く）、未承認の視覚クリック（`click_box`）。Fast-Path と決定論スキャナ内でも適用 |
| Form-Readiness | フォーム送信前に、同一フォーム内の未消費 `values` 対応空欄・引用された空本文欄・空の `required` 欄を検査し、空送信せず直接 `FILL` / `NEEDS_VALUE` へ切り替える。数値不一致時は確定操作をハードブロックする |
| Commit Gate | 操作を Tier 0（閲覧/移動）・Tier 1（ローカル入力）・Tier 2（変更操作）に分類し、境界スコア（`1.5 <= score < 2.5`）または競合する Tier 2 操作は単発の Jev `commit_check` で確認して不確かなら `escalate` する |
| やわらかい外部境界 | 未許可の外部ドメインリンク（`ext`）と画像/PDF リンク（`media`）を減点して同一サイト内リンクを優先し、それでも外部リンクが選ばれた場合は遷移前に単発の `external_nav_check` で確認する（OAuth 等のリダイレクトは遮断しない） |
| `fill` 後の `blur` 検証 | `fill` 直後に通常の text/number/tel 入力欄からフォーカスを外し（combobox / autocomplete 欄はスキップ）再観測する。同じ数・日付の別書式（`1000` が `1,000`、電話番号の桁区切りの変更）は残ったものとして扱い、入力前の値への復帰・空欄化は登録して Arbiter が再入力を避け、第3の値への書き換えは入力済みにせず続け、その欄の候補に `corrected_from` / `corrected_to`（何に直されたか）を示して入れ直せるようにし（再入力を妨げる印は付けない）、`correctedFills` の事実（欄の値と入力値）として Jev に伝え、ホストの `values` がその数・日付の欄に対応する場合だけ確定操作を止める。同じ欄に同じ値を2回入れて2回とも直された場合は2回目から入力済みにし、繰り返さない |
| Arbiter 減点 | ゴールが許していない破壊的・ログイン操作、送信禁止時の送信ボタン、数値目標（`°C`・`kg`・人数・数量・写真番号）や未送信検索が残る状態での確定ボタン、同一状態での無変化操作の繰り返しを強く減点する |
| 統一完了ゲート | Jev・`aux_replan`・`aux_visual_read`・決定論走査の完了申告をすべて `checkpoints` 経由にし、変更を求めるゴールで変更操作が 0 回のまま読み取り完了することを拒否する |
| サインイン障壁 | 厳密なサインイン障壁を検知した際、goal に無関係な別の用事もあるかを Jev に聞く。あれば `start_url` へ戻り、サインインの壁へ進んだ操作は使わずに続ける。完了は goal の残りの部分で判定し、詳細にサインインしなかったページを書く。なければ `NEEDS_HUMAN` で停止する |

### Vision への切り替え

通常の操作は DOM 構造だけで進み、画像は送りません。ページに不可視 canvas があり DOM 候補スコアが低い（`< 2.2`）とき、視覚依存のゴールで DOM スコアが低い（`< 1.8`）とき、または `stuck` で止まる直前に、画面の JPEG を1枚 Jev Vision（`locateBox`）に送って位置を探し `click_box` / `fill_box` を実行します（同じ URL で最大2回）。返された `box` 中心の DOM 要素を `inspectPoint` で調べてから操作するため、`read_only` は守られます。視覚ゴールでは完了前の視覚検証（`verifyVisualClaims`）や Yes/No 視覚回答（`askVisual` → `DoResult.visual`）も行います。`aux.json`・`WIZ_BROWSER_AUX_VISION`・`aux_vision` で補助 Vision モデルを有効にした場合は、viewport JPEG からグラフや Canvas 内文字を自由読み取りしたり、Jev `locateBox` 向けの短い対象説明を生成したりできます。ホスト LLM に画像は届きません。

## `browser_verify`

`expect` を渡すか、`playbook`（と `params`）でその最後のチェックポイントを判定します。`read_whole: true` は画面の外の文字も見ます。`production: true` は、`read_only` でない Playbook を拒否します。

### 期待の書式

| 書式 | 合格の条件 |
| --- | --- |
| `text:文字` | その文字がページにある（`in:<region>\|` 対応） |
| `no-text:文字` | `not:text:文字` の互換別名（`in:<region>\|` 対応） |
| `url:URL`・`url-contains:部分` | アドレス（またはパス。`URL` に `?` があればクエリ、`#` があればフラグメントも比べる）の一致／部分一致 |
| `title:タイトル`・`title-contains:部分` | タイトルの一致／部分一致 |
| `field:ラベル=値`・`field:ラベル<op>N` | 入力欄の完全一致、または数値比較 `<op>`（`=` `!=` `>=` `<=` `>` `<`）。password 欄は `INCONCLUSIVE` |
| `field-contains:ラベル=部分` | 入力欄値の部分一致 |
| `checked:ラベル=true` | チェックボックスやラジオがその状態（`true`・`false`） |
| `exists:ラベル` | 観測済み操作要素（有効・無効問わず）が存在する |
| `enabled:ラベル=true` | 操作要素が有効（`true`）または無効（`false`） |
| `count:ロール<op>N` | 既知 ARIA ロール要素件数が `<op>N` を満たす（CSS セレクタは構文エラー） |
| `number:ラベル<op>N` | フォーム欄または `ラベル: 値` 行の数値が `<op>N` を満たす（通貨・桁区切り・全角数字・単位を正規化） |
| `not:<条件>` | 3値否定（`PASS` ↔ `FAIL`、`INCONCLUSIVE` は維持。二重 `not:` は構文エラー） |
| `in:<region>\|<条件>` | 指定領域のみを対象に評価（入れ子 `in:` は構文エラー） |
| `console-errors<op>N` | 観測済み `console.error` / `pageerror` 件数が `<op>N` を満たす |
| `no-network-error`・`network-errors<op>N` | HTTP 4xx/5xx および `requestfailed` 件数（現在オリジン＋`allowed_domains`、`/favicon.ico` 404 除外） |
| `network-errors-all<op>N` | サードパーティ・`/favicon.ico` を含む全ネットワークエラー件数 |
| `network:部分=ステータス` | 一致する最新リクエストのステータスコードまたはクラス一致（`200`・`2xx` 等） |
| `downloaded:部分` | エラーなしで完了したダウンロードに `部分` を含むファイルがある |
| `visual:主張` | 画面の JPEG を見た Jev Vision の真偽判定（本文読取や一覧抽出には使用不可） |
| `aux:主張`・`aux-visual:主張` | オプトイン補助 LLM / Vision LLM の意味判定（未有効時は `INCONCLUSIVE (aux_disabled)`、`deterministic: false`） |

ページの一部を見ていないなど、判定できなかった検査は `FAIL` ではなく `INCONCLUSIVE` です。`not_visible` 発生時は同一ページ状態につき1回だけ読み取り専用の全文観測（`read: ["text"]`）を自動実行してから確定します。12,000字を超える領域で見つからない文字と、1回の観測に入り切らない数の操作要素があるページで見つからない操作要素も `INCONCLUSIVE` です。

### 結果

- `expect` の場合: `ACCEPT`、`REJECT`（`FAIL` が1つ以上）、`NOT CONFIRMED`。
- `playbook` の場合: `NO REGRESSION`、`REGRESSION`、`NOT CONFIRMED`。検査ごとに前回と比べ、`PASS`、`NEW FAIL`、`STILL FAILING`、`RECOVERED`、`INCONCLUSIVE`、間に Playbook を編集していれば `CHANGED` になります。非決定論チェック（`aux:`・`aux-visual:`）は `REGRESSION` を発火させず、途中停止時は未到達の過去履歴を上書きしません。`INCONCLUSIVE` は、直前の `PASS`・`FAIL` の記録を上書きしません。

## `browser_playbook`

| `action` | 動き | 主な入力 |
| --- | --- | --- |
| `list`・`get` | Playbook、サイトプロファイル、記憶のあるサイトを表示する | `id`、`target_type` |
| `save` | セッション、ログ、または `spec` から `draft` を書く | `id`、`target_type: "site"`、`scope`、`from_session`、`from_log`、`spec` |
| `approve` | 下書きを `approved` に、または教訓の候補を facts にする | `id`、`target_type`。または `url` と `lesson` |
| `delete` | Playbook またはサイトプロファイルを削除する | `id`、`target_type` |
| `record_start`・`record_stop` | 人の実演を録画する | `id`、`url`、`profile`、`save` |
| `memory` | サイト記憶を表示・消去する。教訓の候補を足す・却下する | `host`、`clear`、`url`、`lesson` |
| `runs` | 直近5回の実行を要約する。呼び出し回数、Jev の利用量、停止、計画の直し | `id` か `host` |
| `run_batch` | パラメータ一覧または承認済み Playbook スイートを一括実行する | `id`＋`items`、`playbooks`、`site`＋`kind`、`stop_on_stopped` |

`browser_inspect` とブロッキング版 `browser_playbook(action: "record")` は MCP から廃止されました。統一条件式、`DoResult.downloads`、`browser_session(action: "diagnostics")`、および `record_start`/`record_stop` を使ってください。

[Playbook とサイト記憶](playbooks.ja.md)を参照してください。

## `browser_session`

| `action` | 動き |
| --- | --- |
| `close` | セッションとブラウザを終える。`status` は `done`（既定）・`stopped`・`failed`・`blocked`・`budget`・`error`・`abandoned`。ほかに `reason`、`lesson` |
| `list` | 開いているセッション |
| `diagnostics` | ローカル開発デバッグ用の `console`・`network` 生ログ参照（読み取り専用、`what`・任意 `filter`） |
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

- **一覧全体走査（`auto-scan`）**: 最安の項目を選ぶゴール（ほかの条件がないもの）か、条件に合う項目をすべて集めて回答を送るゴールかは、Jev が goal を読んで判断します（そういう一覧のあるページで、1 回の実行につき 1 回）。goal の言い回しには依存しません。ただし送信を禁じる goal では走査せず、空の回答は送りません。押すのは選んだ行の中だけです。その行が走査を終えたページにないときや、確実に読めない価格（`1.299,00`、`Free`、800文字を超える項目など）があるときは、何も押さず、送りません。対象は静的テーブル・ARIA テーブル・カード・仮想スクロールリスト・無限スクロール・`Show more` / `Load more`・`Next page` ページネーション（最大 15 ページ）を走査します。すべてのスクロールとクリックは `observe` → `readOnly` 確認 → `fresh` → `act` を通ります。
- **読めた範囲**: `list` には `complete`・`reasons`（読み切れなかった理由。`row_limit`・`page_limit`・`scroll_limit`・`time_limit`・`read_only`・`next_unresponsive`・`pager_unrecognized`・`row_unreadable`・`detail_failed`・`total_mismatch`・`read_failed`・`not_from_start`）、`featured_rows`（除いたおすすめ行の数）、`failed_details`（開けなかった詳細ページ）が付きます。`complete` は、一覧の終わりだという根拠があるときだけ `true` です。読み切れていない一覧では、最安の選択、収集した回答の送信、最良の1件への移動をしません。番号だけのページ送りなど認識できない形は `pager_unrecognized` になります。一覧→詳細巡回では理由を `notes` に書きます。
- **ページ送り付きセクション走査（`paginated-section`）**: ページ送り付きのカスタマーレビューや注文履歴テーブル（複数ページ走査後に 1 ページ目へ戻る）を `observe` → `readOnly` 確認 → `fresh` → `act` で走査します。汎用の `read_list` より優先して走るため、複数ページのレビューや注文が 1 ページ目で打ち切られません。
- **自動一覧→詳細巡回（`auto-drilldown`）**: 詳細ページの参照が必要なリンク一覧（検索欄付きルートトップページは除外、最安/最新系でソート未適用時はソート後に先送り）に対し、同一オリジン（または `allow_domains`）の最大 20 件を読み取り専用 `GET` で巡回し、本人専用の一時フォルダへ TSV を書き出して `drilldown`（`file`・`columns`・`lines`・`preview`）を返します。`aux.json`・`WIZ_BROWSER_AUX`・`aux` で補助 LLM を有効にした場合は、`fields` や絞り込みを計画し、TSV から回答集約・訪問済み URL への自動遷移・次工程への事実注入まで完結します。
- **自動ページ/表抽出（`page_extract`）**: `done`（Playbook の実行を除く）・`needs_value`・`stuck`・`budget` のとき、本文が省略されているか構造化 `<table>` がある場合、全文テキスト／Markdown 表をセッション専用の一時フォルダへ保存し `page_extract` を返します（補助 LLM 有効時は `extracted` も生成。`WIZ_BROWSER_PAGE_EXTRACT=0` で無効化可）。

## タブ

複数のタブが開くと、Layer 3a が新しいタブへ自動で切り替え、既存のタブ間も Jev が切り替えることがあります。セッションは今のタブを覚えています。新しいタブの読み込みは最大5秒待ちます。読み込まれないタブが接続を30秒止めたときは、そのタブを閉じて1回だけ接続し直します。タブのタイトルはページの文字なので、データとして扱ってください。

## ファイル

- **アップロード**: `browser_do(files)`。作業ディレクトリの中のファイルだけが使え、秘密らしい名前（`.env*`、`id_rsa`、`*.pem`、`*.key`、`credentials*`、`secrets.json`）は拒否します。Jev に見えるのはラベルだけで、パスは見えません。
- **ダウンロード**: `browser_do(download_dir)`。同じ名前があれば ` (1)` を付けます。`remote` のブラウザには [`remote_tmp_dir`](browsers.ja.md#remote-のブラウザからのダウンロード) が必要です。
- `browsers.json` のブラウザでできるかどうかは、ブラウザによります。`wiz-browser doctor --browser NAME` で試せます。
