# Playbook に残すものと checkpoint の検討

日本語 | [文書の案内](../README.md)

> 検討メモ。`checkpoint` の形式は実装済み（[検証・チェックポイント・停止条件・分岐](checks-and-control-flow.md)）。承認条件と「完了は未確認」の表示も実装済み。研究の学習で通った条件を残すことも実装済み。決着したら残りを同文書と [学習](learning.md) に移して、この文書を消す。

未リリースのため、今の形式との互換性は考えない。

## Playbook の役割

Playbook は定型作業と E2E テストに使う。実行した記録ではなく、**次の実行でも守る約束**（何をするか、何が成り立てば成功か、どこで止まるか）を残す。

| | 定型作業（`workflow`） | E2E テスト（`e2e`） |
| --- | --- | --- |
| 目的 | 作業を終わらせる | 壊れたことに気づく |
| サイトが変わった時 | 自分で立て直す | 失敗する |
| 作り方 | 実行ログから蒸留し、遠回りを除いて、承認する | 仕様を書いて、試して、承認する。ログは手順の下書きにだけ使う |

## 残すもの

| 項目 | `workflow` | `e2e` |
| --- | --- | --- |
| 目的の1文 | 残す | 残す |
| 手順（遠回りを除く） | 残す | 残す |
| 値（`params`） | 変わる値を置き換える | 同じ。テストデータは固定できる |
| 最後の `checkpoint`（成功の条件） | 必須。省くなら理由を書く | 必須 |
| 途中の `checkpoint` | 送信、購入、削除の直前 | 確かめる仕様の各所 |
| `stop_if` | 在庫切れ、価格超過など | 必要な場合だけ |
| `[person]` | 残す | 残す |
| `facts` | Site Profile に残す | 操作に必要なものだけ |

残さないもの: 探索の遠回り、その回だけの値、通らなかった条件、確認していない推測。

E2E の期待値は実行ログから作らない。画面に出た内容を期待値にすると、不具合も正解として固定される。

## checkpoint

`checks` と `assert` をまとめて `checkpoint` にする。条件、NG の時の対応、メッセージを1組で書く。状態を保存して再開する地点という意味ではない。

```toml
[[steps]]
action = "checkpoint"
expect = ["number:合計<=10000"]
on_fail = "human"
reason = "合計が上限の {limit} 円を超えています。数量と送料を確認してください。"
```

| 今の書き方 | まとめた後 |
| --- | --- |
| トップレベルの `checks` | 最後の `checkpoint` |
| `action = "assert"` | 途中の `checkpoint` |
| ステップの `checks` | そのステップの直後の `checkpoint` |
| `browser_do` の `checks` / `assert`、`phases[]` の同じ欄 | `checkpoints` |
| `stop_if`、`action = "branch"` の `when` | 変えない |

`stop_if` は、どの画面でも見張り、当てはまったら止める条件である。決まった地点で確かめる `checkpoint` とは向きとタイミングが違うので、分けたままにする。

### `on_fail`

| 値 | 動き | `reason` を受け取る相手 |
| --- | --- | --- |
| `stop`（既定） | 止めて失敗を返す | ホスト |
| `continue_work` | Jev が作業を続けて、もう一度確かめる（回数に上限） | Jev |
| `human` | 人が確認してから再開する | 画面を見る人 |
| `warn` | 記録して先へ進み、最後は NG にする | 実行結果 |

別の手順へ進む場合は `action = "branch"` を使う。

- 確定操作を押した後は、`continue_work` でも止める。Jev がもう一度押すと二重実行になるため。
- `e2e` では `continue_work` を指定できない。やり直して通ると不具合が隠れるため。描画を待つ `wait_ms` は使える。
- 「判定できない」は NG と分ける。既定は停止し、結果は未判定にする。

### `reason`

- 省略できる。省略時は、満たさなかった条件を表示する。
- `params` の値を入れられる。秘密情報と個人情報は入れない。
- 承認した Playbook の文だけを使う。ページから読んだ文は入れない。`continue_work` では Jev への指示になるため。
- 実際の条件の結果は、`reason` とは別に返す。

## 決まったこと

- Playbook を使わない `browser_do` の最後の条件は、`on_fail = "continue_work"` を既定にする（今の、Jev がやり直す動きを保つ）。
- `on_fail` は `stop`、`continue_work`、`human`、`warn` の4つにする。
- 最後の `checkpoint` がない Playbook は、`e2e` では承認しない。`workflow` では、条件がないことと理由を書けば承認できる。その実行結果には「完了は未確認」と示す。
- 確定操作（送信、購入、保存など）を押した後は、`continue_work` でも `stop` にする。判定には `src/agent/action-risk.ts` のボタン名による分類を使う。名前で見分けるので漏れはある。`restart` で操作は取り消されないので、前の試行で押したものも数える。

## 影響する範囲

Playbook の形式と蒸留、`browser_do` と `browser_verify` の引数、回帰記録のキー、利用者向けの文書とスキル、Jev への state の golden。研究の学習（`research/train/distill.ts`）は、通った `checkpoint` を残す。
