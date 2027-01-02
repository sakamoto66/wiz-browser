# 完了の判定と引数の扱いの設計

日本語 | [文書の案内](../README.md)

> [!NOTE]
> 実装前の設計書（0ベースの検討結果）。実装したら [検証・チェックポイント・停止条件・分岐](checks-and-control-flow.md) と [計画と実行ループ](planning.md) へ移して、この文書を消す。

## 目的と範囲

`status: "done"` と `verified: true` を、**頼まれた内容が、頼まれた値で終わったとき**だけ返す。

対象は監査の B5（[1回目](../research/consistency-audit-2026-12-31.md)）、G2（[2回目](../research/consistency-audit-2026-12-31-2.md)）、R1（[3回目](../research/consistency-audit-2026-12-31-3.md)）、T1（[4回目](../research/consistency-audit-2026-12-31-4.md)）。

## 今の問題

| ID | 起きること | 原因 |
| --- | --- | --- |
| T1 | 開いている Playbook のセッションに `params: { name: "Y" }, restart: true` を渡すと、前の `X` で実行し、`done`、`verified: true` を返す | `laterCall` が `params` を読まない。読まないことを知らせもしない |
| R1 | 開いているセッションに `headed`、`auth`、`profile`、`browser` を渡しても、黙って無視する | 同じ |
| B5 | 目的文の「Stop when … is shown」の文字が出ると、Playbook の手順が残っていても完了になる | `finishIfMet` は最後の `checkpoint` だけを見て、残りの手順を見ない |

G2（人の作業を待つ手順が残っていても完了になる）は、今のコードでは起きない。`finishIfMet` は `checkpoint` を飛ばすが、その先の `finalizeDone` が `needs_human` で止める（2026-12-31 に `ca50a585` で確認）。ただし、別の関数がたまたま受け止めているだけなので、下の設計で1か所にまとめ、テストで固定する。

共通の原因は2つある。**引数を受け取ったのに使わないことがある**。**完了を決める出口が複数あり、検査の内容が違う**（`verifyBeforeFinalize`、`finishIfMet`、`finalizeDone` の直接の呼び出し）。

## 原則

1. 渡された引数は、**使うか、断るか**のどちらかにする。黙って捨てない。
2. 「終わった」という判断は、誰が言っても**申告**でしかない。残っている義務がなくなって初めて完了になる。
3. `verified` は、実際に実行した内容についてだけ言う。

## 設計

### 1. 引数ごとの扱いを決める

`browser_do` の全ての引数について、開いているセッションでの扱いを表で持つ。

```ts
type LaterPolicy =
  | "apply"       // 今のセッションに反映する
  | "same_only"   // 今と同じ値なら通し、違えば断る
  | "call"        // この呼び出しだけに効く
  | "custom";     // 専用の処理がある

const LATER_CALL: Record<keyof DoInput, LaterPolicy> = { /* 全ての引数 */ };
```

`Record<keyof DoInput, …>` なので、引数を足して扱いを決め忘れると、型検査で落ちる。

| 扱い | 引数 |
| --- | --- |
| `same_only` | `playbook`、`params`、`mode`、`browser`、`headed`、`profile`、`auth`、`har`、`download_dir` |
| `apply` | `files`、`checkpoints`、`stop_if`、`phases`、`wait_ms`、`allow_domains`、`allow_controls`、`focus`、`skip`、`read`、`screenshots`、`note`、`max_actions` |
| `call` | `aux`、`aux_vision`、`allow_draft`、`close`、`lesson` |
| `custom` | `goal`、`values`、`session`、`url`、`restart`、`human_done`、`resume_stop` |

- 断るときは、ブラウザに触る前にエラーを返す。文には、今の値、渡された値、次にすること（閉じて新しいセッションを始める）を書く。秘密になりうる `params` の値は書かず、名前だけを示す。
- `same_only` の比較のために、最初の呼び出しの値をセッションの状態に保存する。省略した引数は比べない。
- `max_actions` は今は最初の呼び出しでしか効かない。続きの呼び出しでも反映する。
- Playbook のセッションでは、手順が最初の呼び出しの値で作られている。`params` の名前と同じ `values` を違う値で渡した場合と、`goal` を変えた場合は、`params` と同じように断る。追加の指示は `note` で渡す。params 名でなくても、手順の `target` と一致する `values` は、黙って無視せず同じように断る。`files` も `values` と同じ扱いにする。Playbook でないセッションの `goal` と `values` は、今と同じく反映する。
- ただし、直前の呼び出しが特定の欄の値で止まった場合（日付が2通りに読める、欄が値を直した、確定の前に数値が一致しない）は、その欄への `values`（アップロードは `files`）を受け付ける。訂正後の `params` で Playbook を展開し直し、`expect`、`when`、`what`、最後の `checkpoint`、`stop_if`、notes にも反映する。手順の進み具合と、続きの呼び出しの指定は保つ。`spec_digest` にも反映する。断ると、停止に答える手段がなくなる。
- セッションの状態には形式の版を持たせる（[送信・削除の設計](press-safety.md#4-押した記録pressledger)の「保存と寿命」）。違う版の状態は断るので、`same_only` の比較元がない状態を引き継ぐことはない。

**`params` を変えたいときは、新しいセッションにする（2027-01-01 に決定）。** `restart` で作り直す案は採らない。開始 URL、手順、`facts`、停止条件、確認の条件がすべて `params` から作られるうえ、前の値での送信がすでに済んでいることがある。1つのセッションに2つの作業が混ざると、記録と回帰の比較も成り立たない。件数が多いときは `run_batch` がある。

### 2. 完了の出口を1つにする

`src/agent/completion.ts` の `complete(claim)` だけが `GOAL_REPORTED` を作れる。ほかの場所は申告を渡すだけにする。

```mermaid
flowchart TD
    A["Jev の goal_done"] --> C
    B["一覧の走査・詳細の巡回"] --> C
    D["補助モデル・Vision の回答"] --> C
    E["目的文の Stop when"] --> C
    P["Playbook の手順の終了"] --> C
    C["complete（申告）"] --> O{"残っている義務"}
    O -->|"結果の分からない操作"| U([uncertain])
    O -->|"人の作業"| H([needs_human])
    O -->|"手順がまだ"| W(["作業を続ける（2回まで）"])
    O -->|"変更がまだ"| M(["1回差し戻し、次は escalate"])
    O -->|"一覧を読み切れていない"| X([escalate])
    O -->|"checkpoint が不合格・未達の warn"| F(["on_fail に従う<br/>warn は check_failed / check_inconclusive"])
    O -->|"見た目の確認がまだ"| V(["1回だけ差し戻す"])
    O -->|"なし"| OK([done])
    classDef jev fill:#cfe2ff,stroke:#1f6feb,color:#000
    classDef logic fill:#eceff1,stroke:#607d8b,color:#000
    class A,D jev
    class B,E,P,C,O,H,U,W,M,X,V,F,OK logic
```

義務は、計画と記録から毎回計算する。上から順に調べ、最初に残っていたもので決める。

| 順 | 義務 | 残っているとき |
| --- | --- | --- |
| 1 | この試行に、結果の分からない確定操作がない（[押した記録](press-safety.md#4-押した記録pressledger)） | `uncertain` |
| 2 | 人の作業（`actor = "human"`）が済んでいる | `needs_human` |
| 3 | 実行すべき手順が残っていない | 続ける。2回を超えたら `check_failed` |
| 4 | 変更を頼む目的なら、変更を1回以上した | 1回差し戻し、次は `escalate`（今と同じ） |
| 5 | 一覧の全件が要る操作（最安の選択、条件に合う行を集める走査、[`goal_policy`](press-safety.md#3-目的が許していることgoalpolicy) が全件を比べて選ぶと答えた目的）なら、読み切った（保存した [`Coverage`](list-reading.md#1-1つの読み取り役) による） | `escalate` |
| 6 | 最後の `checkpoint` が合格し、未達の `warn` がない | 不合格は `on_fail` に従う。`warn` は `check_failed` か `check_inconclusive` |
| 7 | 見た目の確認が要る目的なら、それが合格 | 1回だけ差し戻す。2回目は通す（今と同じ） |

- 3 の「残っている手順」は、今の `findBlockingStep` が数えるもの（制御の手順、後ろにある操作を持つ手順、次のフェーズの手順）に、**カーソル位置の手順が操作を持つ場合**を足す。今はこれを数えないので、最後の送信が未実行でも完了になる。文章だけの手順は Jev への指示なので、完了を止めない。条件に合わず飛ばしたものと、分岐で通らなかったものは残りに数えない。文章の手順の後に `checkpoint` がある定義は、実装のときに、完了が `check_failed` にならないことを確かめる。
- 4 は、今は補助モデルと Vision の申告にだけ効く。すべての申告に広げる。変更を頼む目的かは、語の判定（`asksChange`）をやめ、[`goal_policy`](press-safety.md#3-目的が許していることgoalpolicy) で Jev に聞く。語の判定は「Show me the change log」に当たって読むだけの作業を行き止まりにし、日本語の「削除してください」には当たらないためである。すでに望みの状態だった場合（「オンにして」で最初からオン）は、`checkpoint` があればその合格で満たしたとみなす。
- 4 の「変更を1回以上した」と、節4の「判定の後に操作をしていない」は、履歴ではなく[台帳の通し番号](press-safety.md#4-押した記録pressledger)で数える。4 が数えるのは、`not_sent` を除いた `view` 以外の記録（`commit` と、入力・選択・アップロード・チェックの切り替えなどの `local`）で、「Show more」のような閲覧のクリックは変更にしない。`verified` の鮮度は、`not_sent` を除き、閲覧を含む全記録で数える。履歴には、例外で終わった操作と走査の押下が入らないためである。
- 5 は、走査が読み切れなかった時点でも `escalate` する。通常のループに戻すと、途中の一覧のまま確定操作を押せるためである。義務5の検査は、その取りこぼしを受け止める。
- 5 に当たらない、読むだけの作業は、一覧が途中でも `done` を返す。`list.complete: false` と理由を付ける（2027-01-01 に決定）。
- 7 は、今は Jev の `goal_done` の経路にだけ効く。段階2では今の範囲のままにし、ほかの経路へ広げるのは段階3にする。

### 3. 「Stop when … is shown」の扱い

`tasks/` の43ファイルの目的文がこの書き方を使っている。すぐに廃止すると、比較してきた成績が大きく動く。そこで2段階にする。

1. 文字が出たら、完了ではなく**申告**として `complete()` に渡す。手順が残っていれば完了にならない。手順のない目的では、今と同じ結果になる。先に、達成の後にも手順が残る Playbook（`research/playbooks/fieldnote-shop/date_format.toml` は「Schedule delivery」を複数回押す）から余分な手順を落とす。蒸留でも落とす。残すと、もう一度押すか `escalate` になる。
2. `stop_if` と `checkpoints` への移行を別の実験として測り、成績が下がらなければ正規表現を消す。

### 4. `verified` の意味

| 値 | 条件 |
| --- | --- |
| `true` | 最後の条件をすべて判定し、すべて合格した。かつ、判定の後に操作をしていない |
| `false` | 不合格がある |
| `null` | 判定できないものがある。または、判定の後に操作をした |

判定ごとに、何番目の操作の後に判定したかを記録する。Playbook の実行では、結果に `params` の名前と、手順と値から作った要約値（`spec_digest`）を添える。ホストは、どの内容についての `verified` かを確かめられる。

`run_batch` の各項目にも、`list.complete` と理由、`unsupportedFields`、`spec_digest` を載せる。`list.complete: false` の項目は `passed` と分けて数える。

## 段階

| 段階 | 内容 | 影響 |
| --- | --- | --- |
| 1 | 引数の表と `same_only` の拒否 | 今は通る呼び出しがエラーになる。Jev には影響しない |
| 2 | `complete()` に出口をまとめる。`Stop when` を申告にする。義務1は[送信・削除](press-safety.md#段階)の段階1までは、今の `uncertain_attempt` で判定する | Playbook の手順が残る場合の結果が変わる |
| 3 | 義務4、義務5、義務7をすべての申告に広げる、`verified` の鮮度 | 完了の判定が変わる |

段階1は測定なしで入れられる。段階2と3は、[送信・削除の設計](press-safety.md#段階)と同じ方法で測る。義務5は[一覧を読む](list-reading.md#段階)の段階1の後、義務4は `goal_policy` の後に入れる。

確かめること:

- 引数を1つずつ、同じ値と違う値で渡す表のテスト。反映、拒否のどちらかになり、無言で通るものがない。
- 申告の種類（7つの経路）と義務の種類（7つ）の組み合わせのテスト。義務が残っていれば、どの経路でも `done` にならない。
- `completion.ts` 以外が `GOAL_REPORTED` を作らないことを `tests/architecture.test.ts` で確かめる。

## 採らなかった案

| 案 | 理由 |
| --- | --- |
| 無視した引数を、結果の警告で知らせる | ホストが読み落とすと、違う値の `verified: true` がそのまま残る |
| `restart` で `params` を入れ替える | 上の理由。二重の送信にもつながる |
| 出口ごとに足りない検査を足す | 新しい出口ができるたびに、同じ漏れが起きる |

## 決めたこと

2027-01-01 に決定した。

| 項目 | 決定 |
| --- | --- |
| 測定の方法 | [送信・削除の設計](press-safety.md#段階)と同じ |
| `headed: true` を断るか、画面のあるブラウザで開き直すか | 断る。今の状態を黙って捨てないためである。`needs_human` の案内文も「新しいセッションで `headed: true`」に直す。同じ案内がある `src/mcp/schemas.ts`、`src/mcp/prompts.ts`、`docs/reference/tools.md`、`docs/reference/tools.ja.md`、`README.md`、`README.ja.md` も合わせて直す（`docs/guide/` と `skills/wiz-browser-setup` の `headed` の記述も確かめる） |
