# 学習の設計

日本語 | [文書の案内](../README.md)

## 目的と範囲

一度分かったことを次の実行に使う。ただし、誤った知識は成功率を大きく下げるので、通常の操作の判断に使うのは、ユーザーが承認したものだけにする。例外は、Vision で要素を探すときの位置の手がかり（landmarks）だけである。

この文書は、何を、いつ記録し、誰に渡すかを扱う。ファイルの形式と操作方法は [Playbook のリファレンス](../reference/playbooks.ja.md) を参照。

## 設計（今の実装）

### データの種類

| データ | 書く人 | 使う条件 | 使い道 |
| --- | --- | --- | --- |
| facts | ホストか人が下書き、ユーザーが承認 | 承認済み | Jev の質問、ホストの計画 |
| Playbook の手順 | 実行記録の蒸留、操作の記録、手書き | 承認済み | `needs_plan` の `suggested_items` |
| lesson の候補 | ホスト | 使わない。承認すると facts になる | 承認待ちの一覧 |
| landmarks | 自動 | Jev Vision で探すときだけ | 要素の位置の手がかり |
| transitions | 自動 | 操作の判断には使わない | 記録と振り返り |
| 実行記録 | 自動。30日で削除 | 蒸留と振り返りのときだけ | Playbook の下書き、失敗時の比較 |

```mermaid
flowchart LR
    HOSTW["ホスト: lesson"] -->|候補| CAND[("lesson の候補")]
    CAND -->|"ユーザーの承認"| PB[("承認済み<br/>facts と steps")]
    RUN["ブラウザ操作の実行"] --> LOG[("runs ログ 30日")]
    LOG -->|"playbook save（蒸留）"| DRAFT[("draft<br/>Playbook / Site Profile")]
    REC["人の操作の記録"] --> DRAFT
    HOSTF["ホスト / 人: facts を書く"] --> DRAFT
    DRAFT -->|"ユーザーの承認"| PB
    PB -->|"facts"| JEV["Jev"]
    PB -->|"facts と steps（計画の返答のたび）"| HOST["ホスト"]
    RUN -->|"transitions landmarks"| MEM[("Site Memory（手元だけ）")]
    MEM -->|"landmarks（Vision のときだけ）"| JEV
    classDef jev fill:#cfe2ff,stroke:#1f6feb,color:#000
    classDef host fill:#ffe0b2,stroke:#e65100,color:#000
    classDef browser fill:#fff9c4,stroke:#f9a825,color:#000
    classDef logic fill:#eceff1,stroke:#607d8b,color:#000
    classDef jump fill:none,stroke:#888,stroke-dasharray:4 3
    class JEV jev
    class HOST,HOSTW,HOSTF host
    class RUN,REC browser
```

蒸留が作るのは手順だけである。facts は、入力で渡したもの、セッションが持っていたもの、承認した lesson から入る。

### 置き場所とサイトの区別

| データ | 公開サイト | ローカルのページ（`file://`、loopback、プライベート IP） |
| --- | --- | --- |
| Playbook、Site Profile | ユーザー側かプロジェクト側 | プロジェクト側 |
| Site Memory | `~/.wiz-browser/memory/` | プロジェクトの `.wiz-browser/memory/`（Git に載せない） |
| 実行記録、ログイン状態 | ユーザー側 | ユーザー側 |

同じ `localhost:3000` に別のアプリが立つことがあるため、ローカルのページは host だけで区別しない。キーは `WIZ_BROWSER_MEMORY_SITE`、承認済み Site Profile の id、プロジェクトと host:port（`file://` ではフォルダ）の順で決める（`src/storage/memory-key.ts`）。

### 読み込み

ホストは計画を書くたびに、今のページの facts を受け取る。枠の記号は [計画と実行ループ](planning.md#全体の流れ) と同じで、`PRK` は学習データの照合（`src/service/knowledge.ts` の `refreshFacts`、`siteKnowledge`）を表す。

1段目: プランニングと再プランニング

```mermaid
---
config:
  layout: elk
---
flowchart TD
    U([ユーザの指示]) --> PH1["PH1 ホスト: browser_do goal url"]
    PH1 --> PB1["PB1 ページを開く<br/>開始 URL で照合し、facts をセッションへ<br/>allowed_domains と read_only はここで固定"]
    PB[("承認済みの Playbook / Site Profile<br/>facts と steps")] --> PB1
    PB1 --> PRK["PRK 今のページの URL で照合<br/>facts をセッションに追加"]
    F5([⑤ 再プランニングから]) --> PRK
    PB2[("承認済みの Playbook / Site Profile<br/>facts と steps")] --> PRK
    PRK -- "初回・作り直し：facts、steps" --> PR1["PR1 needs_plan<br/>site_knowledge: facts<br/>suggested_items: 手順書の steps"]
    PRK -- "停止の後：facts" --> FR2["FR2 停止をホストへ返す<br/>site_knowledge: facts"]
    PR1 -- "facts、手順の下書き" --> PH2["PH2 ホスト LLM: facts を読んで<br/>チェックリストと values を書く・直す"]
    FR2 -- "facts を含む返答" --> PH2
    PH2 --> T1b([① プラン実行へ])
    classDef jev fill:#cfe2ff,stroke:#1f6feb,color:#000
    classDef host fill:#ffe0b2,stroke:#e65100,color:#000
    classDef browser fill:#fff9c4,stroke:#f9a825,color:#000
    classDef logic fill:#eceff1,stroke:#607d8b,color:#000
    classDef jump fill:none,stroke:#888,stroke-dasharray:4 3
    class PH1,PH2 host
    class PB1 browser
    class PRK,PR1,FR2 logic
    class F5,T1b jump
```

2段目: ステップ実行

```mermaid
---
config:
  layout: elk
---
flowchart TD
    F1([① プラン実行から]) --> ERB{"ERB 次の動作"}
    ERB -- "項目を選ぶ" --> SJK["SJK Jev: チェック項目の質問<br/>facts"]
    SJK --> SJJ["SJJ Jev: 操作と対象を選ぶ<br/>facts"]
    ERB -- "そのまま" --> SJJ
    SJJ -- "操作" --> SBX["SBX ブラウザ操作"]
    SJJ -- "NOT_VISIBLE" --> SJZ["EJV SJZ Jev: Vision で探して実行<br/>landmarks"]
    M2[("Site Memory")] -- "landmarks" --> SJZ
    SBX --> T1c([① プラン実行へ])
    SJZ --> T1d([① プラン実行へ])
    ERB -- "停止" --> T5([⑤ 再プランニングへ])
    classDef jev fill:#cfe2ff,stroke:#1f6feb,color:#000
    classDef host fill:#ffe0b2,stroke:#e65100,color:#000
    classDef browser fill:#fff9c4,stroke:#f9a825,color:#000
    classDef logic fill:#eceff1,stroke:#607d8b,color:#000
    classDef jump fill:none,stroke:#888,stroke-dasharray:4 3
    class SJK,SJJ,SJZ jev
    class SBX browser
    class ERB logic
    class F1,T1c,T1d,T5 jump
```

| データ | Jev の質問（操作、項目、比較、完了確認など） | Jev Vision | ホスト |
| --- | --- | --- | --- |
| facts | ○ | × | 計画の返答のたび |
| Playbook の手順 | チェックリストになった後 | × | `suggested_items` |
| landmarks | × | ○ | × |
| lesson の候補 | × | × | 一覧を求めたときだけ |

- 開始ページの facts は残し、返答を作るときに今のページの分を足す。`playbook` で指定した手順書の facts は常に含める。
- `WIZ_BROWSER_PLAN_KNOWLEDGE=0` は、ホストへの `site_knowledge` を止める。

### 書き込み

自動で記録するもの。

```mermaid
flowchart TD
    SBX["SBX ブラウザ操作を実行"] -->|"click select hover<br/>リスト項目の中と危ないラベルは除く"| T[("transitions<br/>tried changed miss to")]
    SJZ["Vision のクリック"] -->|"ループ内は画面が変わったときだけ"| L[("landmarks")]
    CLOSE["セッションを閉じる"] --> OK{"done で verify が false でなく、<br/>根拠があるか"}
    OK -- "はい" --> K["ok を加算し ok_at を更新<br/>操作の判断には使わない"]
    OK -- "いいえ" --> N([数えない])
    K --> T
    T -- "続けて画面が変わらない" --> G["miss 5 回で削除"]
    classDef browser fill:#fff9c4,stroke:#f9a825,color:#000
    classDef host fill:#ffe0b2,stroke:#e65100,color:#000
    classDef logic fill:#eceff1,stroke:#607d8b,color:#000
    class SBX,SJZ browser
    class CLOSE host
    class OK,K,G logic
```

`ok` を足すのは、実行が成功した根拠があるときだけである。根拠は、ホスト自身による `done`、`verify()` の成功、コードが判定できる項目のどれか。`close: true` で Jev の `DONE` だけを根拠に閉じた実行は数えない。

承認が要るもの。

```mermaid
flowchart TD
    DO["ホスト: browser_do の lesson<br/>最初の呼び出しを含む"] --> C[("候補 1ページ15件")]
    CL["ホスト: browser_session close の lesson<br/>返答で承認の手順を案内"] --> C
    C --> Q{"ユーザーの判断<br/>ホストが browser_playbook memory で一覧"}
    Q -- "承認: browser_playbook approve（url、lesson）" --> D{"そのサイトの Site Profile"}
    Q -- "却下: browser_playbook memory clear（url、lesson）" --> X([削除])
    Q -- "未判断" --> W([使わないまま残る])
    D -- "承認済みがある" --> F[("facts に追加")]
    D -- "ない" --> NEW["承認済みの Site Profile を作る"] --> F
    D -- "下書きだけ" --> E([エラー: 先に下書きを確認して承認])
    classDef jev fill:#cfe2ff,stroke:#1f6feb,color:#000
    classDef host fill:#ffe0b2,stroke:#e65100,color:#000
    classDef browser fill:#fff9c4,stroke:#f9a825,color:#000
    classDef logic fill:#eceff1,stroke:#607d8b,color:#000
    classDef jump fill:none,stroke:#888,stroke-dasharray:4 3
    class DO,CL,Q host
    class D,NEW logic
```

候補にできるのは140字以内で、`@`、URL、長い数字を含まない文。ページごとに15件まで残る。

### 振り返りと共有

セッションを閉じると、返答の `review` がホストに振り返りを頼む。wiz-browser はファイルを書かない。保存と承認はユーザーの同意の後、コミットはユーザーが行う。

```mermaid
flowchart TD
    C["セッションを閉じる"] --> S{"status"}
    S -- "done" --> OK["review: success<br/>実行した手順"]
    S -- "blocked budget error abandoned" --> NG["review: failure<br/>実行した手順と、うまくいった手順"]
    R[("承認済みの手順書<br/>なければ同じサイトの成功ログ")] --> NG
    OK --> H1["ホスト: 残す手順と facts を提案"]
    NG --> H2["ホスト: 比べて原因と対策を1文にする"]
    H1 -->|"ユーザーが同意"| D[("下書き")] -->|"承認"| P[("Playbook / Site Profile")]
    H2 -->|"ユーザーが同意"| L[("lesson の候補")] -->|"承認"| P
    P -->|"ユーザーがコミット"| G[("リポジトリ")]
    classDef host fill:#ffe0b2,stroke:#e65100,color:#000
    class H1,H2 host
```

ほかの人に広がるのは、承認してコミットした Playbook と Site Profile だけである。操作が1件もない実行では頼まない。`WIZ_BROWSER_REVIEW=0` で止められる。

## 設計の判断

### lesson は承認制にする

| 案 | 使われる条件 | 誤りの外し方 | 結果 |
| --- | --- | --- | --- |
| **A 承認制** | ユーザーが承認して facts になった後 | ファイルから消す | **採用** |
| B 自動と根拠 | コードが判定した達成があるとき | 期限切れ、1件ずつ削除 | 不採用。作業の達成は、lesson が正しい根拠にならない |
| C すぐ使う | 書いた直後から | 1件ずつ削除 | 不採用。誤りに気づく手段がない |

画面が矛盾を示さない誤りは、自動では外せない。失敗として観測されず、通常の利用には `verify()` もないためである。そこで、入口で人が見る。

### 自動記録した操作をヒントとして見せない

「以前うまくいった操作」を停止の返答に載せても、立て直せた数は変わらなかった。効果のない情報でホストの文脈を増やさないため、Jev にもホストにも見せない。landmarks だけは、DOM で見つからない要素を探す場面に限って使う。

### 手順書は下書きとして渡す

承認済みの手順を、そのままチェックリストにはしない。サイトが変わっていることがあるので、ホストが今の画面と見比べてから送る。

### サイトを指紋で見分けない

title や favicon から同じアプリを推定する案は採らない。開発中のアプリは既定の title のままのことが多く、誤って一致すると、別のアプリの知識を使ってしまう。

## 根拠になった測定

成功は、WebArena の2行を除き、タスクの `verify()` で数えた。WebArena は WebArena-Verified の評価器による得点で、別の指標である。`kn_*` は、ページが教えないことを知識で補う課題。

| 比べたもの | 条件 | 結果 |
| --- | --- | --- |
| 正しい lesson（なし → あり） | pi、各10回 | `kn_orders` 0 → 10、`kn_parcel` 0 → 10、`kn_account` 0 → 8、`item_moved` 8 → 10 |
| 誤った lesson（なし → あり） | pi、各10回 | `qty_stepper` 10 → 2。**害あり** |
| 誤った lesson、画面が矛盾を示す課題 | pi、各10回 | `terms_scroll` 9 → 10、`item_moved` 9 → 10。無視された |
| 停止の返答にヒントを載せる | 各72回 | 48 と 48。差なし |
| 自動記録した操作を見せる | Haiku、各8回 | `date_format` 8 と 8、`qty_stepper` 8 と 8、`terms_scroll` 1 と 1、`menu_invoice_v2` 6 と 8。差は確認できない |
| 手書きの lesson（WebArena の GitLab） | pi、弱い5タスクで計24回 | 12 → 15。ばらつきの範囲 |
| 手書きの lesson（WebArena、ほかの9タスク） | pi、計45回と44回 | 43/45 と 41/44。ばらつきの範囲 |

最初の3行は、lesson をそのまま見せていたときの測定である。今の方式（承認して facts にする）では測っていない。

## 制限と未確認の点

- ホストが自分から lesson や手順書を提案するか、`review` に応じるかは測っていない。
- 承認後の facts が lesson と同じ効果を出すかは測っていない。lesson は学んだページに付くが、facts はサイト全体に渡る。
- 途中までの実行から作った手順書は範囲が狭すぎ、4件中2件で使われなかった。
- 手順書を下書きとして渡す方式は、Haiku では成功率を下げる可能性が残る。
- 実行中に別のサイトへ移っても、次に止まるまで、そのサイトの facts は Jev に渡らない。
- 実行記録は、プロジェクトやサイトごとに分けて保存しない。
