# ツール

[English](tools.md) | 日本語

7つの MCP ツールの入力、動き、返答をまとめます。各ツールの正確な入力スキーマは MCP クライアントに表示されるもので、このページはその説明です。仕事別の使い方は[利用ガイド](../guide/usage.ja.md)を参照してください。

## 一覧

| ツール | 用途 |
| --- | --- |
| [`browser_do`](#browser_do) | 目的に向けて進める。チェックリストが済むまで、Jev が操作を1つずつ選ぶ |
| [`browser_read`](#browser_read) | ページを読む。概要、要素、抽出、一覧から詳細、視覚の質問 |
| [`browser_act`](#browser_act) | 操作を1つだけ自分で行う |
| [`browser_verify`](#browser_verify) | 期待どおりかを確かめる。Playbook の検査で回帰も見る |
| [`browser_inspect`](#browser_inspect) | タブ、コンソール、ネットワーク、ダウンロード |
| [`browser_playbook`](#browser_playbook) | サイトプロファイル、Playbook、録画、サイト記憶 |
| [`browser_session`](#browser_session) | セッションの終了と一覧、保存プロファイル、保存ログイン |

`browser_do` で `session` を省略して `url` または `playbook` を渡すと新しいセッションを開き、返答の `session` で ID を返します。継続・遷移・`read`/`act`/`verify`/`inspect`/`close`/`auth_save`/`save(from_session)` ではその `session` ID が必須で、省略するとエラーになります。別プロセスがロック中の名前を明示すると busy エラーです。[セッションとログイン](configuration.ja.md#セッションとログイン)を参照してください。

### 役割分担

| 担当 | 役割 |
| --- | --- |
| ホストエージェント（コーディングエージェント） | 目的、チェックリスト、値を書く。実サービスの変更をユーザーに確認する。結果を確かめ、計画を見直し、セッションを閉じる |
| Jev（TypeSafe API） | 観測済みの要素と、ホストが渡した値を番号で選ぶ。画面の JPEG についての Vision の質問に答える |
| wiz-browser | 選択肢を観測済みの要素とホストの値に限る。操作の直前に鮮度を確かめ、`read_only` と `allow_domains` を守らせ、結果が不確かな変更を繰り返さない |

## `browser_do`

### 呼び出しの流れ

1. **最初の呼び出し**: `goal` と `url`（または `playbook`）。セッションとページを開き、入力欄と画面の手がかりを付けて必ず `needs_plan` を返します。この呼び出しで渡した `checklist` は使われません。
2. **2回目**: `checklist` と `values`。全項目が済むか、何かで止まるまで Jev が進めます。
3. **止まったら**: 変えるものだけを渡して呼び直します（`checklist_edits`、`values`、`note`、`human_done`、`completed_items`、`restart`）。
4. **終わり**: `close: true` なら `done` になった時点で閉じます。それ以外は `browser_session` で閉じます。

```text
browser_do(goal: "2名のプランを安い順に表示する", url: "https://example.com/plans")
→ status: "needs_plan", plan_request: { fields, page_evidence, suggested_items?, site_knowledge?, format }

browser_do(
  checklist: [
    { id: "guests", what: "人数が2名になっている", done_when: "field:人数=2" },
    { id: "sorted", what: "プランが安い順に並んでいる",
      done_when: "プランの一覧が価格の安い順に並んでいる", requires: ["guests"] }
  ],
  values: { "人数": "2" },
  close: true
)
→ status: "done", checklist: { done: ["guests", "sorted"], open: [] }
```

### 入力

| 入力 | 意味 |
| --- | --- |
| `goal` | 到達したい状態。画面で見える状態で終える。新しいセッションでは必須（`playbook` があれば省略可） |
| `url` | 開くページ。新しいセッションでは必須（Playbook に `start_url` があれば省略可）。2回目以降は別のページを開く |
| `checklist` | 順序のない項目。セッションのチェックリストを置き換える |
| `checklist_edits` | ID を指定した変更。`upsert` は置き換えか追加、`remove` と `exempt` は削除 |
| `completed_items` | 引き渡された `host`・`human` の項目のうち、済んだものの ID |
| `values` | Jev が入力してよい文字列。キーは入力欄のラベル。同じラベルは上書き |
| `files` | Jev がアップロードしてよいファイル。キーは入力欄のラベル。[ファイル](#ファイル)を参照 |
| `note` | 続きの実行へのヒント |
| `lesson` | サイトについての事実。ユーザーが承認するまでは[候補](playbooks.ja.md#教訓の候補)として残るだけ |
| `human_done` | `needs_human` で頼まれた操作を人が終えた |
| `restart` | 開始ページから新しい試行を始める（1セッション最大3試行） |
| `close` | `done` ならセッションを閉じる |
| `playbook`・`params`・`allow_draft` | 指定した [Playbook](playbooks.ja.md) を使う |
| `mode`・`allow_controls` | `read_only` は何かを変えうる操作を拒否する。`allow_controls` はユーザーが承認したボタン名 |
| `allow_domains` | ページを読み込んでよいホスト。[許可ドメイン](browsers.ja.md#許可ドメイン)を参照 |
| `profile`・`auth`・`headed`・`browser` | セッションの始め方。[セッションとログイン](configuration.ja.md#セッションとログイン)と[ブラウザ](browsers.ja.md)を参照 |
| `download_dir`・`screenshots`・`har` | 保存するもの。[ファイル](#ファイル)と[ログ](configuration.ja.md#ログ)を参照 |

### チェックリスト

| キー | 必須 | 意味 |
| --- | --- | --- |
| `id` | はい | 英数字・`_`・`-` の1〜32文字。ほかの項目から参照する |
| `what` | はい | 何が成り立てばよいか。操作の仕方は書かない |
| `done_when` | はい | コードが判定する[期待の書式](#期待の書式)、または Jev が判定する文 |
| `requires` | いいえ | 先に済んでいるべき ID（AND）。配列の要素は OR。例: `["login", ["card", "bank"]]` |
| `kind` | いいえ | `act`（既定）、`condition`、`compare`、`collect`、`read`（ホストがページを読む。`actor: "host"` が必要） |
| `kind_args` | `compare`・`collect` では必須 | `criterion`（必須）、`more`、`max_pages`、`max_scrolls`。[長い一覧](#長い一覧)を参照 |
| `actor` | いいえ | `agent`（既定）、`human`（人が窓で操作する）、`host`（ブラウザの外の作業） |
| `type` | いいえ | `state`（既定）はページごとに判定し直す。`event` は一度済んだら済みのまま |

- 最大30項目です。知らない ID、ID の重複、キーの不足、`requires` の循環は、理由を付けて `needs_plan` で差し戻します。3回目の差し戻しで `plan_invalid` になります。
- 目的に画面で見える状態や値が含まれるなら、`done_when` は期待の書式で書きます。文で書いた条件は、Jev の次の選択と一緒に聞くので、判定が1ステップ遅れます。
- 後から画面で見えなくなること（「カートに入れた」など）は `type: "event"` にします。次のページで済みが外れません。`event` の項目と、人やホストが済ませた項目は、呼び出しと試行をまたいで済みのままです。
- 着手できる項目が1つならそれを進めます。複数あれば、どれを先に進めるかを Jev に聞きます。
- 着手できる `host`・`human`・`read` の項目があると、`needs.pending_items` を付けて返ります。作業を終えたら、`completed_items`（または `human_done: true`）で知らせます。
- 目的か項目に数字があり、画面の数値の欄に対応する値がないと、Jev を動かす前に `needs_value` を返します。入れたい値か、今の表示でよければその値を渡します。

### `needs_plan` の内容

| `plan_request` のキー | 内容 |
| --- | --- |
| `fields` | 画面の入力欄。ラベル、種類、今の値、選択肢。パスワード欄は含まない |
| `page_evidence` | スクロールできるか、ページ送りの部品、一覧の終わりを示す文字 |
| `suggested_items` | 一致した承認済み Playbook の手順、または一覧全体・検索の目的向けの下書き。画面に合わせて直して使う |
| `site_knowledge` | このページの承認済みの [facts](playbooks.ja.md) |
| `format` | チェックリストの書式の要約 |

### ステータス

| ステータス | 意味 | 次にすること |
| --- | --- | --- |
| `done` | 全項目が済んだ。または Jev が完了を報告し、反する証拠がない | 画面を確かめて閉じる |
| `needs_plan` | 使えるチェックリストがない | `plan_request` を見て `checklist` を書き、呼び直す |
| `plan_invalid` | チェックリストが3回差し戻された | 閉じて項目を直し、新しいセッションで始める |
| `needs_value` | 渡されていない値が必要 | `values` に足す。分からなければユーザーに聞く |
| `needs_human` | ログイン、確認コード、CAPTCHA、`human` の項目 | `headed: true` の窓で人が操作し、その後 `human_done: true` |
| `escalate` | `host`・`read` の項目に着手できる。または、目的にない手順に Jev が出会った | 項目を済ませて知らせる。または `needs.why` を読んで計画を直す |
| `stuck` | 進んでいない。[止まる条件](#止まる条件)を参照 | チェックリストを直す、`note` を足す、`browser_act(resume: true)` で1手進める |
| `blocked` | 先に進む操作が画面にない | 別の `url` や `restart` で計画を直す。または `blocked` で閉じる |
| `read_only` | `read_only` が操作を拒否した | 報告する。またはユーザーの承認を得て `allow_controls` に入れる |
| `uncertain` | 変更が起きたかどうか分からない | **繰り返さない。** 画面を確かめ、`abandoned` で閉じて報告する |
| `budget` | この試行で30操作または60回の判断に達した（`browser_act` の操作は数えない） | `restart: true`、または `budget` で閉じる |
| `jev_failed` | Jev から使える答えがなかった。何も実行していない | 呼び直す |
| `error` | 対応するステータスがない結果 | `needs.why` を読んで閉じる |

`done` は申告で、証拠ではありません。呼び出しの失敗（引数の誤り、ブラウザの切断など）は、ステータスではなく MCP のエラーになります。

返答にはほかに、`actions`（この呼び出しで行った操作）、ページの `text` と `elements`、`checklist`（済みと未完了の項目。停止後は `exemption_suggestions` も）、`delta`（前回からの変化。変わっていない本文は再送しない）、`collected`・`compared`、停止後の `site_knowledge` が入ります。

### 止まる条件

上限に達したときのほか、次の場合に `stuck` で止まります。

- 3回続けて操作しても画面が変わらない。または、スクロール、クリック、ホバーを行き来している
- 8ステップ続けて、済んだ項目が増えない。または、同じ項目を3回選んでも済まない
- 項目や数値が残っているのに、Jev が完了を3回報告した
- `compare`・`collect` の走査が一覧の終わりに届かなかった（呼び直すと続きから再開する）
- `GET`・`HEAD`・`OPTIONS` 以外のリクエストを送って画面が変わらなかったクリックを、もう一度選んだ。2度目は押さない

### 操作前のガード

| ガード | 拒否するもの |
| --- | --- |
| 鮮度 | 読み取った後にページが変わった場合の、すべての操作 |
| `read_only` | `GET` 以外の送信、アップロード、フォーム外のボタン、未承認の視覚クリック |
| 数値 | 欄の数値が `values` と違うときに、確定するボタン。2回拒否した後は `escalate` |
| ログイン | パスワード欄のあるフォームのログインボタン（`actor: "human"` の項目がない場合） |
| 未完了の走査 | `compare`・`collect` の項目が残っているときの、確定するボタン（購入、送信、削除など） |

### Vision への切り替え

通常の操作はページの構造だけで進み、画像は送りません。必要な部品が観測した要素の中にないとき、または `stuck` で止まる直前に、画面の JPEG を1枚 Jev Vision に送って位置を探します（同じ URL で最大2回）。クリックの前にその位置の要素を調べるので、`read_only` は守られます。数値ガードが本文由来の不一致で止めるとき（および `browser_act` で本文由来または `click_box` の確定操作か判定するとき）にも、確認のため画面の JPEG を1枚 Jev Vision に送ることがあります。ホストに画像は届きません。

## `browser_read`

ページを変えずに読みます。

| `mode` | 返すもの | 入力 |
| --- | --- | --- |
| `summary`（既定） | 本文（4,000文字まで）と領域 | `read_kinds` |
| `elements` | 画面内の要素。`browser_act` で使う番号付き | `query`、`all`（画面外も含める） |
| `extract` | コードがページから写したデータ。`COMPLETE` か `PARTIAL` と取得元 | `kind`（`table`・`list`・`link`・`fields`・`text`）、`within`、`columns`、`table`、`rows`（`raw`・`data`）、`expect_count`、`format`（`json`・`table`・`csv`・`markdown`）、`out` |
| `drilldown` | 一致した一覧の行ごとに、詳細ページの項目（ファイルに保存） | `match`、`link_text`、`fields`、`max_items`（既定20、最大100）、`more`、`within`、`columns`、`table`、`rows`、`out` |
| `visual` | 画面に見えるものについての Jev Vision の答え | `question`、`choices` |

`drilldown` は同じオリジン（またはセッションの許可ドメイン）の詳細ページだけを `GET` で開き、最後に一覧へ戻ります。`more` がなければ、`max_items` まで一覧の次ページのリンクを `GET` でたどります。追加読み込みのボタンは押しません。一覧の残りがあるときは `notes` で知らせます。`match` は一覧の行の文字だけで判定し、詳細ページは見ません。`link_text` がないときは、サイドの列（メニューや関連一覧）の行を除きます。`fields` が取るのは項目名と値の組です。詳細ページの表も常に読むので、注文の明細のような複数列の表の値も取れます。行は返り値に直接入りません。表の1行を1行（その項目の一覧の行と URL 付き）にしたタブ区切りで、本人だけが読める一時フォルダのファイルに書き出し、セッションを閉じると削除します。強制終了で残ったフォルダは、最後の書き込みから1日たつと、後のセッションがフォルダを作るときに削除します。返るのは `file`、`columns`、`lines`、`preview`（先頭の約2,000文字までの行。全行が入ったときは `notes` で知らせます）です。`out` はファイル名の指定で、名前の部分だけを使います。`read_kinds` はページ全体の読み取りを足します。[観測の範囲](#観測の範囲)を参照してください。

`summary` がページの一部を省いたときは `hint` で知らせます。`extract` はスクロールせずにページ全体を読みます。

## `browser_act`

操作を1つ行います。`target` は `browser_read(mode: "elements")` の番号です。`visual_target` は部品を言葉で指定し、Jev Vision が位置を探します（`click` と `fill` だけ）。

| `action` | 入力 |
| --- | --- |
| `navigate` | `url` |
| `click` | `target` または `visual_target` |
| `fill` | `target` または `visual_target`、`text`（`""` で消去） |
| `select` | `target`（`番号:選択肢`） |
| `scroll` | `direction`。スクロール領域は `target` |
| `press` | `key`（既定 `Enter`） |
| `upload` | `target`、`file` |
| `tab` | `tab`（1から） |
| `wait` | |

`resume: true` は、操作の後に `browser_do` へ制御を戻します。返答の `stale` は、ページが変わっていて何も実行しなかったことを示します。`refused` はガードが拒否した理由、`uncertain` は同名のステータスと同じ意味です。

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
| `visual:主張` | 画面の JPEG を見た Jev Vision が真と判定する。`checks` だけで使え、`done_when` では使えない |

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
| `runs` | 直近5回の実行を要約する。呼び出し回数、Jev の利用量、`browser_act`、停止、計画の直し | `id` か `host` |

[Playbook とサイト記憶](playbooks.ja.md)を参照してください。

## `browser_session`

| `action` | 動き |
| --- | --- |
| `close` | セッションとブラウザを終える。`status` は `done`（既定）・`blocked`・`budget`・`error`・`abandoned`。ほかに `reason`、`lesson`、`exempt_items`（免除する項目。ログに残る） |
| `list` | 開いているセッション |
| `profile_login`・`profile_list`・`profile_delete` | 保存プロファイル |
| `auth_save`・`auth_list`・`auth_delete` | 保存ログイン |

閉じても、ページのボタンは押しません。開いたセッションは必ず閉じてください。返答の `review` は、実行で分かったことを残すための材料です。[実行後の振り返り](playbooks.ja.md#実行後の振り返り)を参照してください。

## 観測の範囲

1回の観測には、見えている文字6,000字、操作250件（画面外は近い順に200件まで）、`main/form:Reservation` や `nav#2` のような領域40個までが入ります。

- Playbook の `focus` の領域は、ページ全体の文字を含めて先に出ます。`skip` の領域は要約にだけ出て、その操作は選択の対象になりません。画面外の操作も対象ですが、上限があります。鮮度の確認は、`focus`・`skip` に関係なく同じです。
- `read_kinds` は、ページ全体の読み取りを12,000字まで足します。種類は `outline`・`text`・`table`・`list`・`link`・`control`・`media` で、`none` は無効にします。入力欄の値は含みません。

## 長い一覧

| `kind` | 動き | 結果 |
| --- | --- | --- |
| `compare` | 先頭からスクロールし、`criterion` に最も合う項目を残す | `compared.best` |
| `collect` | 先頭からスクロールし、`criterion` に合う項目を100件まで残す | `collected.items` と `seen`・`matched` |

- `kind_args.more` は、続きを表示する部品（「もっと見る」、次のページへのリンク）の名前です。書かないと、今のページだけを走査します。
- スクロールは100回、`more` を押すのは10回までです。`max_scrolls`（最大300）と `max_pages`（最大50）で変えられます。
- 一覧の終わりまで届いたとき（`stopped: "bottom"`）だけ、項目が済みになります。届かなければ止まり、次の呼び出しで続きから再開します。
- 最安・最高の価格を選ぶ場合は、完了した `collect` の価格とコードで照合します。食い違えば項目は済みになりません。

## タブ

複数のタブがあると Jev が切り替えることがあり、セッションは今のタブを覚えています。新しいタブの読み込みは最大5秒待ちます。読み込まれないタブが接続を30秒止めたときは、そのタブを閉じて1回だけ接続し直します。タブのタイトルはページの文字なので、データとして扱ってください。

## ファイル

- **アップロード**: `browser_do(files)` または `browser_act(action: "upload")`。作業ディレクトリの中のファイルだけが使え、秘密らしい名前（`.env*`、`id_rsa`、`*.pem`、`*.key`、`credentials*`、`secrets.json`）は拒否します。Jev に見えるのはラベルだけで、パスは見えません。
- **ダウンロード**: `browser_do(download_dir)`。同じ名前があれば ` (1)` を付けます。`remote` のブラウザには [`remote_tmp_dir`](browsers.ja.md#remote-のブラウザからのダウンロード) が必要です。
- `browsers.json` のブラウザでできるかどうかは、ブラウザによります。`wiz-browser doctor --browser NAME` で試せます。
