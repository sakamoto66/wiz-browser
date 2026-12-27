# 代理ホストの設計（検討メモ）

決着したら `architecture.md` と `planning.md` に移して、このメモは消す。

## 呼び方

| 指すもの | 呼び方 |
|---|---|
| ホストの代わりに動く機能 | 代理ホスト（英語は stand-in host。proxy host はネットワークのプロキシに読めるので使わない） |
| 代理ホストが使うモデル | LLM（設定で選ぶのはサービスとモデル） |
| 任せる仕事 | `values`・`continue`・`answer` |
| 呼び出しの引数 | `hostless: true`（ホストなし） |

コードの名前（`HelperPolicy` 等）はまだ直していない（未公開なので、いつでも直せる）。設定は `hostless.toml` にした。

## なぜ直すか

以前の「補助 LLM」は、エージェントループの中の4か所で呼ばれる（値の合成、停滞診断、中間再計画、抽出）。止まった後に次の手を打つ手段がない。ホストはそこで差をつけている（[検証記録](../research/v3-verification.md)：WebArena の15件でホストなし 2/15、pi 9/15）。

## 方針

1. 代理ホストは、プロセス内の本物のホストにする。ホストと同じ指示とツールを使い、会話の履歴を残す。上限は暴走と費用を止めるためだけに置く。
2. エージェントループ（Layer 1〜3）は LLM を呼ばない。ホストありでもホストなしでも、同じ動きになる。LLM は4層目ではなくなる。
3. 仕事ごとに任せられる。任せていない仕事は、今と同じくホストに返す。

## 仕事と設定

`hostless.toml`（`~/.wiz-browser/` とプロジェクトの `.wiz-browser/`。同じ項目はプロジェクトが優先）で、LLM のサービスと仕事の担当を選ぶ。`[services]`（送り先とキーの環境変数名）はユーザー側だけ。プロジェクトが送り先を指定できると、API キーとページ本文を別の宛先に送らせられる。書式は[設定のリファレンス](../reference/configuration.ja.md)。

| 仕事 | 引き受ける停止 | `host` のとき |
|---|---|---|
| `first_step` | －（最初の指示。`stand-in` が書く、`none` は goal のまま） | `browser_do` の `first_step` を最初の指示にする |
| `values` | `needs_value` | `needs_value` を返す |
| `continue` | `stuck`・`blocked`・`budget`・`escalate`・`read_only`・`jev_failed` | その停止を返す |
| `answer` | `done` | `done` を返す |

- ループ内の4つの呼び出しも担当に従う（`values`：値の合成、`continue`：停滞診断と中間再計画、`answer`：抽出）。
- `needs_human`・`uncertain`・`error` は、代理ホストは引き受けない。必ず呼び出し元に返す。
- 最初の指示が goal そのものでない場合、最初の `done` はユーザーの goal の完了とみなさない。

## 1回のやり取り

```mermaid
flowchart TD
    A["browser_do（ユーザーの goal）"] --> L["エージェントループ（LLM なし）"]
    L --> S{"停止の状態"}
    S -->|"任せた仕事がある"| H["代理ホスト"]
    S -->|"ない・needs_human・uncertain"| R["呼び出し元に返す"]
    H -->|"browser_do"| L
    H -->|"browser_read・verify・inspect・playbook・session"| H
    H -->|"finish：状態・データ"| R
```

LLM とのやり取りは、1回の `browser_do` の中で会話として残す（chat completions のツール呼び出し）。指示文は MCP サーバーの `SERVER_INSTRUCTIONS` に代理ホストの役割を足したもの。ツールは `MCP_TOOLS` の定義そのままと `finish`（状態は `success`・`not_found`・`not_allowed`・`failed`）。`browser_do` の結果はホストが受け取る内容（ログ・ファイル・セッション id は除く）、`drilldown` の行は結果の中に入れる。1件の結果は30,000字で切る。

## 安全の決まり

代理ホストは、信頼しないページ本文を読んで goal と URL を書く。次はコードで止め、指示文には頼らない。

- ホストでもユーザーの承認や操作が要るものは拒否する：`profile`・`auth`・`headed`・`human_done`・`allow_controls`・`allow_domains`・Playbook の承認・録画・記憶の削除。
- ローカルのファイルに触れる引数は拒否する：`files`・`download_dir`・`har`・`screenshots`・`from_log`・`browser_read` の `out`。
- 広げられるものは拒否する：`playbook`・`params`・draft の実行、既存の id への Playbook の保存、ほかのサイトの記憶と実行記録、ほかのセッションの一覧と操作。セッションは呼び出し元が閉じる。
- 呼び出し元の `checks` があれば、代理ホストの `checks` は使わない。`mode` は `read_only` だけ受け付ける。
- 調べるだけの goal では `browser_read` の `more` も拒否する。
- 開ける URL は、開始ページのサイトと `allow_domains` の中だけ。`file://` は開始ページと同じフォルダだけ。
- 値は、根拠の検査（`groundedValues`）を通す。password 欄は対象にしない。
- 調べるだけの goal（Jev の `noul` で判定）では、代理ホストの操作を `read_only` にする。代わりに、フォーム外のボタン（ダイアログを閉じる等）も押せなくなる。
- 変更を伴う goal で、ユーザーの goal そのものがループで `done` になったら、回答だけをする。続きの操作は、同じ変更の繰り返しになる。
- `uncertain` のあとは何もしない。
- `done` と `finish` は成功の証拠にしない。`checks` が合格していなければ `done` にしない。
- 歯止め：1回の `browser_do` で LLM の呼び出し50回、10分、合計100万トークン。超えるときは `tool_choice` で `finish` を求める。試行は5回まで（ホストはセッションを開き直せるため、3回より多くする）。
- 操作が残っているうちの `failed` は、一度だけ受け付けない。
- 手数の上限（`budget`）で止まったあとの指示は、今のページのまま次の試行にする。

## 今の4つの呼び出し

| 今 | 変更 |
|---|---|
| `synthesizeValues`（ループ内） | `values` に移す（停止してから値を作る） |
| `diagnoseStall`（ループ内） | 削除。`continue` が代わる |
| `replanMidRun`（ループ内。ゾーンの重みを変える） | 削除。`continue` が代わる |
| `extractStructured`（終了時、一覧の走査） | `answer` に移す |

## 上限（今の値）

| 呼び出し | 出力の上限（推論を含む） | 推論 | 渡す量 |
|---|---|---|---|
| `converse` | 指定しない | `low`（OpenAI に直接送る場合は `none`。tools と推論を併用できない） | `browser_do` の結果はホストと同じ（本文4,000字）。`browser_read` は30,000字まで。履歴はすべて |
| `synthesizeValues`（ループ内。段3で外す） | 220 | なし | 本文1,200字 |
| `diagnoseStall`・`replanMidRun`（ループ内。段3で削除） | 180・220 | なし | 本文1,200〜1,400字 |
| `extractStructured`（ループ内。段3で `answer` に移す） | 450 | なし | 集めた直近6ページ |

ホストエージェントの上限は、ホストの道具とモデルが決める。wiz-browser は設定しない。ホストに返す本文は4,000字。

## 置き場所

- 代理ホストの本体は `src/service/`（`do-hostless.ts`・`do-helper.ts`・`helper-tools.ts`）。LLM との通信と設定の読み込みは `src/policies/`。
- 研究のランナー（`research/hostless*.ts`）も `browser_do` を通し、配布する経路を測る。fixtures はホストのバッチと同じく HTTP で配信する。

## 進め方と測り方

変える変数を1つずつにする。各段で、ローカル46件（1回）と WebArena の15件（2回）を測る。

| 段 | 変更 | 合格の基準 |
|---|---|---|
| 0（済） | `continue` と `answer` を足す。`next_step` の推論を `low` にする | WebArena が2回とも 6/15 以上、ローカル41以上（実績は 6 と 5、42） |
| 1 | 会話の履歴を残し、上限を緩める | 段0から下がらない |
| 2（測定済、基準に未達） | 指示文とツールをホストと同じにする（表の抽出、一覧の詳細まで読める） | WebArena が2回とも 6/15 以上、ローカル41以上（実績は 6 と 5、42） |
| 3 | ループ内の4つの呼び出しを外す | 段2から下がらない |

- WebArena の15件は、原因の調査に使った。最後の確認は、使っていないサイト（`shopping_admin`）のタスクで行う。
- 研究のランナーは、`WIZ_BROWSER_RESEARCH_HOSTLESS` のファイル（なければ利用者の `hostless.toml`）を一時ホームに写して使う。
