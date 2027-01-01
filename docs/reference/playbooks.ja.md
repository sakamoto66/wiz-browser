# Playbook とサイト記憶

[English](playbooks.md) | 日本語

wiz-browser が実行の間に残すサイトの知識と、それを誰が見るかをまとめます。

## 概要

| 種類 | 作り方 | 使い道 |
| --- | --- | --- |
| サイトプロファイル（`<site>/_site.toml`） | 下書きとして書き、ユーザーが承認する | サイト共通の facts、ログインページ、主なページ、ホスト |
| Playbook（`<site>/<name>.toml`） | セッション・ログ・録画から作るか、手で書き、ユーザーが承認する | 1つの手順と、そのパラメーターと検査 |
| サイト記憶（`memory/*.json`） | 自動で記録する | 位置は Vision が使う。残りは人が読むための記録 |

通常の実行に使うのは、承認済みの facts と Playbook だけです。自動で記録したものを、Jev やホストに助言として渡すことはありません。例外は、Vision が部品を探すときに使う位置だけです。

```mermaid
flowchart LR
  SRC["セッション、実行ログ<br/>または録画"] -->|"save"| D["下書き"]
  H["ホストが渡す教訓"] --> C["候補"]
  D -->|"試してから、ユーザーが承認"| A["承認済みの<br/>facts と手順"]
  C -->|"ユーザーが承認"| A
  A -->|"facts と steps（notes）"| JEV["Jev"]
  A -->|"facts（停止時の site_knowledge）"| HOST["ホストエージェント"]
```

## ファイルの置き場所

| 範囲 | フォルダ | 用途 |
| --- | --- | --- |
| プロジェクト | 作業ディレクトリから上にたどって最も近い `.wiz-browser/playbooks/` | Git で共有する。同じ ID ならユーザー側より優先 |
| ユーザー | `~/.wiz-browser/playbooks/` | 個人用 |

- `browser_playbook(action: "save")` は、`scope: "user"` を指定しなければプロジェクトに書きます。
- ローカルのページ（`file://`、相対パス、loopback、プライベート IP、`.localhost`）の Playbook とプロファイルは、プロジェクトにだけ保存できます。
- 秘密情報や個人情報は書かず、`params` にします。
- ひな型は [`examples/playbooks/`](../../examples/playbooks/) にあります。

## サイトプロファイルのファイル

```toml
# .wiz-browser/playbooks/hotel-planisphere/_site.toml
site = "hotel-planisphere"
title = "Hotel Planisphere"
status = "draft" # "draft" | "approved"
domains = ["hotel-example-site.takeyaqa.dev"]
base_url = "https://hotel-example-site.takeyaqa.dev/ja/"
facts = ["Check-in date takes YYYY/MM/DD"]

[login]
required = false
url = "https://hotel-example-site.takeyaqa.dev/ja/login.html"

[[pages]]
url = "https://hotel-example-site.takeyaqa.dev/ja/plans.html"
purpose = "Plan list"
```

| キー | 意味 |
| --- | --- |
| `site` | ID。フォルダ名と同じ。英数字・`-`・`_` |
| `title`・`description` | サイトの説明 |
| `status` | `draft` または `approved` |
| `domains` | 自動で一致させるホスト。何も制限しない |
| `allowed_domains` | ページを読み込んでよいホスト。任意で、書くと強制される。[許可ドメイン](browsers.ja.md#許可ドメイン)を参照 |
| `base_url` | サイトのアドレス |
| `facts` | サイトについて正しいこと。1文ずつ。Jev とホストに渡す |
| `viewport` | ページの大きさ。例: `"1280x720"` |
| `[login]` | `required` と `url` |
| `[[pages]]` | 主なページの `url` と `purpose` |

## Playbook のファイル

```toml
# .wiz-browser/playbooks/hotel-planisphere/reserve.toml
id = "hotel-planisphere/reserve"
title = "Reserve a room on Hotel Planisphere"
status = "draft" # "draft" | "approved"
domains = ["hotel-example-site.takeyaqa.dev"]
# allowed_domains = ["hotel-example-site.takeyaqa.dev"] # optional strict boundary
start_url = "https://hotel-example-site.takeyaqa.dev/ja/plans.html"
mode = "normal" # "normal" | "read_only"
# viewport = "1280x720" # optional per-playbook viewport override
# focus = ["main"]
# skip = ["header"]
facts = [
  "Check-in date takes YYYY/MM/DD",
]
steps = [
  "Open the selected plan and switch to the new tab",
  "Fill check-in={checkin}, nights={nights}",
  { what = "Checkpoint: the booking is complete", action = "checkpoint", expect = ["text:予約を完了しました"] },
]

[params]
checkin = "Check-in date (YYYY/MM/DD)"
nights = "Number of nights"
```

| キー | 意味 |
| --- | --- |
| `id` | `<site>/<name>`。パスと同じ |
| `title` | `browser_do` に `goal` がないときは、目的にもなる |
| `kind` | `workflow`（既定・定型作業向け）または `e2e`（UI テスト・回帰記録付き） |
| `status`・`domains`・`allowed_domains`・`viewport`・`facts` | サイトプロファイルと同じ（サイトプロファイルにも `focus`・`skip` を設定可） |
| `start_url` | 開始ページ。相対パスは、`.wiz-browser/` があるフォルダから解決する |
| `mode` | `normal` または `read_only` |
| `steps` / `[[steps]]` | 順番に並べた手順。文字列配列（`[person] ` で始まる手順は必ず `needs_human` 停止）または構造化テーブル（`id`・`what`・`actor`・`action`・`target`・`role`・`within`・`value`）。確認のステップは `action = "checkpoint"` で、条件を `expect`、NG の時の対応を `on_fail`（`stop`・`continue_work`・`human`・`warn`）、返す文を `reason` に書く。`on_fail` の既定は `stop`。ただし `workflow` の最後の条件は、文字列の手順があるか、ほかに手順がなければ `continue_work` になる。`continue_work` は確定ボタンを押した後は `stop` になり、`e2e` では指定できない。`action`＋`target` が一意に一致するステップは Layer 3 Fast-Path が 0-Jev で実行し、UI 変化時は Layer 2 Jev へ自動フォールバックする（`fallback` が `none` のときを除く） |
| `expect` | チェックポイントの条件。[期待の書式](tools.ja.md#期待の書式) または `visual:...`。末尾に並ぶ `checkpoint` ステップが Playbook の最後の条件で、`browser_do(playbook)` の完了時に判定し、回帰状態を記録する（途中のステップの条件も `e2e` では記録する）。末尾でも `id`・`when`・`on_inconclusive`・`wait_ms`・`next` を持つステップは、手順の順番で判定する |
| `fallback` | ステップの `target` に合う操作対象が1つに決まらないときの動作。`jev`（`workflow` の既定。Jev が引き継ぐ）または `none`（`e2e` の既定。`check_failed` で終わる） |
| `no_checkpoint_reason` | `workflow` の Playbook に最後のチェックポイントがない理由。なしで承認するには必須。`done` の実行結果には `unconfirmed` が付き、ページ本文も省かない |
| `[output]` | 任意。成功時の Compact Receipt に含める抽出項目（`fields`・`table`） |
| `focus`・`skip` | 先に読む領域と、本文から外す領域（その領域の操作も選べなくなる） |
| `[params]` | パラメーターとその説明。`start_url`・`title`・`steps`・`expect` の `{name}` を置き換える |

## 自動での一致

`playbook` を指定せずに `browser_do` がセッションを開くとき:

- 開始ページのホスト（またはローカルのファイル）に合う承認済みの**サイトプロファイル**が、`facts`、`allowed_domains`、`viewport`、`focus`、`skip` を自動適用します。
- 承認済みの Playbook は**自動実行しません**（意図しない手順の誤爆防止）。URL と目的に合う承認済み Playbook がある場合は、返答の `suggested_playbook` で ID を知らせます。
- 明示的に `browser_do(playbook: "<id>", params: ..., close: true)` を呼ぶと、構造化 `[[steps]]` の Layer 3 Fast-Path ＋ Layer 2 Jev ハイブリッド実行、`[person]` / `actor = "human"` での確実な `needs_human` 停止、チェックポイントの自動判定と回帰記録、および成功時の **Compact Receipt**（全文 `text` を省いた軽量レシート）が 1 回の呼び出しで完結します。
- 大量実行や E2E スイート実行には `browser_playbook(action: "run_batch", ...)` を使います（1 Playbook × 複数 `items`、複数 `playbooks`、または `site` 指定の E2E 一括実行を 1 ホストターンで完了）。
- 下書きは自動一致・`run_batch` の対象になりません。試すときは `browser_do(playbook, allow_draft: true)` を指定すると `trial_diagnostics`（ステップごとの Fast-Path / Jev フォールバック記録と `skip` 候補）が返ります。

facts は、実行が停止したときに今のページでも探し直して `site_knowledge` に加えます。途中で移ったログイン先や決済先の facts も加わります。`allowed_domains` と `read_only` は、開始時のまま変わりません。

TOML が壊れたファイルと、値が不正なファイル（`wait_ms = 20000`、`mode` の誤字、形式の違う `viewport` など）、`id` や `site` がパスと違うファイルは、`allowed_domains` も含めて使われず、実行は続きます。ファイル名と理由は、返答の `broken_files`、`browser_playbook(action: "list")`、`wiz-browser doctor` に出ます。

## Playbook を教える

1. **材料を1つ集める**
   - 開いているセッション: `browser_playbook(action: "save", id, from_session: true)`
   - 実行または録画のログ（失敗した実行も可）: `save` に `from_log`
   - 人の実演: `id` と `url` を付けて `record_start`、人が窓で操作、`record_stop`。下書きが保存される
2. **下書きを確かめる。** 入力した値は `params` に、記録できなかった操作は `[person]` の手順になります。
3. **試す。** `browser_do(playbook, params, allow_draft: true)` で実行し、結果を確かめます。
4. **承認する。** ユーザーが同意した後にだけ、`browser_playbook(action: "approve", id)` を呼びます。承認するには、Playbook の末尾に `checkpoint` ステップが必要です。完了を確かめられない `workflow` は、代わりに `no_checkpoint_reason` を書けば承認できます。`e2e` は書いても承認できません。

MCP プロンプト `teach_playbook` と、スキル `wiz-browser-site`（`npx skills add sakamoto66/wiz-browser`）が、この流れをエージェントに案内します。

## 回帰の検査

`browser_do(playbook)` と `browser_verify(playbook)` は、検査ごとに前回の結果と比べ、新しい結果を保存します。実行の直後の `browser_verify(playbook)` は、その実行と比べることになります。実行が `NEW FAIL` と報告した検査は、そこでは `STILL FAILING` で、結果は `NO REGRESSION` です。実行の返答の `regression` を見てください。保存先は、ユーザーの Playbook が `~/.wiz-browser/playbooks-state/`、プロジェクトの Playbook がプロジェクトの `.wiz-browser/playbooks-state/`（Git の対象外）です。結果の読み方は [`browser_verify`](tools.ja.md#browser_verify) を参照してください。

## 教訓の候補

教訓は「日付欄は YYYY/MM/DD で入力する」のような、サイトについての1文です。`browser_do`、終了時の `lesson`、または `browser_playbook(action: "memory", url, lesson)` で渡します。

- 候補として残るだけで、誰にも渡しません。
- 決めるのはユーザーです。`browser_playbook(action: "approve", url, lesson)` で、そのサイトの承認済みプロファイルの facts に加わります。プロファイルがなければ作ります。下書きのままなら、先にそれを承認してください。
- `browser_playbook(action: "memory", clear: true, url, lesson)` で却下します。
- 140字以内、ページの種類ごとに15件までです。メールアドレス、URL、長い数字に見えるものは残しません。

誤った facts は害になります。画面に矛盾が出ないことがあるためです。正しいと分かっているものだけを承認してください。

## 実行後の振り返り

セッションを閉じた返答には `review` が入ります。内容は行った手順で、失敗したときは、承認済みの Playbook か、同じサイトで成功した過去の実行の手順も付きます。ホストはこれを使って、Playbook・facts・教訓を提案します。wiz-browser が自分で書くことはありません。承認もコミットもユーザーが行います。`WIZ_BROWSER_REVIEW=0` で省けます。

## サイト記憶

ページの種類ごとに記録します（パスの数字は `:n`、英小文字の単語と `v2` のような版番号はそのまま残し（入力した値や秘密を含む区切りは書いたままでは残しません）、それ以外は `:x` にし、クエリの値は捨てます）。

| 残すもの | 上限 | 使う相手 |
| --- | --- | --- |
| 操作: 何をクリック・選択・ホバーし、何回画面が変わり、どこへ移ったか | 1ページ30件、1サイト200ページ | なし。`browser_playbook(action: "memory", host)` で表示する |
| Vision が見つけた部品の位置 | 1ページ15件 | 部品を探すときの Vision |
| 教訓の候補 | 1ページ15件 | 承認されるまでなし |

- 入力した文字、欄の値、一覧の行やカードの中のラベルは記録しません。
- ファイルは `~/.wiz-browser/memory/<host>.json` です。プロジェクトの中で開いたローカルのページは、そのプロジェクトの `.wiz-browser/memory/`（Git の対象外）に記録します。
- ローカルのページのキーは、`WIZ_BROWSER_MEMORY_SITE`（指定した場合はユーザー側に保存）、承認済みのサイトプロファイル、ホストとポートの順に決まります。
- `WIZ_BROWSER_MEMORY=0` で記憶を止めます。`WIZ_BROWSER_MEMORY_USE=0` は、記録を続けて位置を渡しません。
- `browser_playbook(action: "memory", clear: true, host)` で1サイト分を消します。`host` を省くと全サイト分を消します。
