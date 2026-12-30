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
| Playbook の手順（`[[steps]]` / `steps`） | 実行記録・録画の構造化蒸留、手書き | 承認済み・明示指定（または `allow_draft: true`） | Layer 3 Playbook Fast-Path（0-Jev 実行）＋ `[person]` 停止保証 ＋ Layer 2 Jev フォールバック |
| Playbook の `checkpoint` / `[output]` | 蒸留または手書き | 承認済み・明示指定 | `browser_do` 内で自動検証・回帰記録・成功時 Compact Receipt 生成 |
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
    PB -->|"facts と steps（notes）"| JEV["Jev"]
    PB -->|"facts（停止時の site_knowledge）"| HOST["ホスト"]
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

`browser_do` は開始時に一致した承認済み **Site Profile** の `facts`・`focus`・`skip`・`viewport`・`allowed_domains` を自動適用する。Playbook 本体は誤爆防止のため自動実行せず、一致候補がある場合は `suggested_playbook` を返す。明示的に `playbook` が指定されたときのみ、構造化 `[[steps]]` を Layer 3 Playbook Fast-Path（一意一致時は 0-Jev 実行、`actor = "human"` / `[person]` は必ず `needs_human` 停止、不一致時は Layer 2 Jev へ自己修復フォールバック）で実行し、Playbook の `checkpoint` 自動判定・回帰記録・成功時 Compact Receipt（`[output]` 抽出、全文 `text` 省略）まで 1 コールで完結する。大量実行・E2E スイートは `browser_playbook(action: "run_batch")` で 1 ホストターンで処理する。枠の記号は `src/service/knowledge.ts` の `refreshFacts`、`siteKnowledge`（`PRK`）を表す。

1段目: 開始時・停止時の注入と返却

```mermaid
---
config:
  layout: elk
---
flowchart TD
    U([ユーザの指示]) --> PH1["PH1 ホスト: browser_do goal url"]
    PH1 --> PB1["PB1 ページを開く<br/>開始 URL で照合し、facts と steps（notes）を Plan へ<br/>allowed_domains と read_only はここで固定"]
    PB[("承認済みの Playbook / Site Profile<br/>facts と steps")] --> PB1
    PB1 --> T1b([① 3層ループへ])
    LOOP_STOP(["ループが停止<br/>（done / uncertain 以外）"]) --> PRK["PRK 今のページの URL で照合<br/>facts をセッションに追加"]
    PB2[("承認済みの Playbook / Site Profile<br/>facts")] --> PRK
    PRK --> FR2["FR2 停止をホストへ返す<br/>site_knowledge: facts"]
    FR2 --> PH2["PH2 ホスト: facts を読んで<br/>values / note 等を補い再開"]
    PH2 --> T1b
    classDef host fill:#ffe0b2,stroke:#e65100,color:#000
    classDef browser fill:#fff9c4,stroke:#f9a825,color:#000
    classDef logic fill:#eceff1,stroke:#607d8b,color:#000
    classDef jump fill:none,stroke:#888,stroke-dasharray:4 3
    class PH1,PH2 host
    class PB1 browser
    class PRK,FR2,LOOP_STOP logic
    class T1b jump
```

2段目: ステップ実行

```mermaid
---
config:
  layout: elk
---
flowchart TD
    F1([① 3層ループから]) --> L2P["L2P Jev: 並列知覚（perceive）<br/>service_facts と notes（Playbook steps）を参照"]
    L2P --> ARB{"Arbiter"}
    ARB -- "操作" --> SBX["SBX ブラウザ操作"]
    ARB -- "vision_fallback" --> SJZ["SJZ Jev: Vision で探して実行<br/>landmarks"]
    M2[("Site Memory")] -- "landmarks" --> SJZ
    SBX --> T1c([① 3層ループへ])
    SJZ --> T1d([① 3層ループへ])
    ARB -- "停止" --> T5([停止・再介入へ])
    classDef jev fill:#cfe2ff,stroke:#1f6feb,color:#000
    classDef browser fill:#fff9c4,stroke:#f9a825,color:#000
    classDef logic fill:#eceff1,stroke:#607d8b,color:#000
    classDef jump fill:none,stroke:#888,stroke-dasharray:4 3
    class L2P,SJZ jev
    class SBX browser
    class ARB logic
    class F1,T1c,T1d,T5 jump
```

| データ | Jev の並列知覚（`perceive`） | Jev Vision | ホスト |
| --- | --- | --- | --- |
| facts | ○（`service_facts`） | × | 停止時の `site_knowledge` |
| Playbook の手順 | ○（`notes`） | × | — |
| landmarks | × | ○ | × |
| lesson の候補 | × | × | 一覧を求めたときだけ |

- 開始ページの facts は残し、停止して返答を作るときに今のページの分を足す。`playbook` で指定した手順書の facts と `steps` は常に含める。
- `browser_playbook(action: "list")` は、承認済みの Playbook の `facts` も返す。`done` で終わる実行は `facts` を返さないため、値の単位や形式は `params` を決める前にホストが読む必要がある。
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

`ok` を足すのは、実行が成功した根拠があるときだけである。根拠は、ホスト自身による `browser_session(close)`、`verify()` の成功、`browser_do(checkpoints)` がすべて通ったこと（`checks_passed`）のどれか。`checkpoints` なしで `close: true` とした実行は Jev の `DONE` だけが根拠になるため数えない。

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

### 手順書は補助ヒントとして渡す

承認済みの手順（`steps`）は、`params` を展開した上で `plan.notes` として Jev に渡す。サイトが変わっていることがあるため、固定の命令列ではなく参照ヒントとして使い、実際の画面観測と合わせて操作を選ぶ。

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
