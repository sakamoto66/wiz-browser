# 計画と実行ループの設計

日本語 | [文書の案内](../README.md)

## 目的と範囲

ユーザーの指示を、順序を固定した手順ではなく、達成条件と前提を持つチェックリストに分ける。ホストが画面を見て書き、Jev が進められる項目を選んで操作し、コードが済みを記録する。

この文書は、`browser_do` の呼び出し、1回の試行のループ、停止条件を扱う。引数と返り値は [ツールのリファレンス](../reference/tools.ja.md)、facts と手順書の渡し方は [学習](learning.md) を参照。

## 設計（今の実装）

### チェック項目

1項目は、何をするか（`what`）、どうなったら済みか（`done_when`）、何の後か（`requires`）を持つ。

- `requires: ["c1", ["c2", "c3"]]` は「c1 かつ（c2 または c3）」。循環は、どちらの枝にあっても受け付けない。
- `type: "state"` は画面で見える状態、`"event"` は一度起きた事実。出来事は、済みになったら消さない。
- `collect` と `compare`（走査）は、一覧の最後まで読んだら済みになり、次の呼び出しにも引き継ぐ。項目の `kind`・`kind_args`・`requires` が変わったとき、前提の項目が追加または変更されたとき、`restart` や別の URL への移動のときは、読み直す。
- `collect` は画面内の行と、そこから途切れずに DOM にある行（広い空き、文字のない行、同じ文字の行の手前まで）を読み、そこまで一度にスクロールする。40行ずつの判定は5件まで並列で送る。読んだ行は保持し、条件だけが違う `collect` は、URL、高さ、画面内の行、操作の回数が同じでページ送りをしていなければ、走査せずに判定し直す。
- `more` のない `compare` が、`more` のある `collect` を `requires` に持つときは、その `more`（と `max_pages`）で同じページを読む。ないと、表示中のページだけを比べてしまう。
- `actor` は実施する人。`agent` は Jev、`host` はホスト、`human` はユーザー。
- `done_when` が述語（`url:`、`text:` など）ならコードが判定し、自然文なら Jev が判定する。
- 項目は30件まで。1回の質問で Jev に判定させる自然文は8件まで。

### 長いページの検索

観測に入る画面外の要素には上限があるので、長いページでは Jev に目的の要素が見えず、1画面ずつのスクロールになる。Jev が下へのスクロールを選び、画面より下の操作対象(名前と周囲の文字で1件)が200件を超えるときは、着手できる項目の文と共通する単語が多い順にコードで並べ(少数の行にしかない単語ほど重い)、1位の場所へスクロールする(`src/agent/flow/find.ts`)。同じ点の行が1画面より離れているときや、共通する単語がないときは、選ばれたスクロールをそのまま行う。Jev には聞かず、行うのはスクロールだけで、押すかどうかは Jev が選ぶ。同じ試行・URL・目的では1回だけ。

### 入力の直後にボタンを押すとき

欄を離れたときに値を戻すページでは、押す直前まで入力値が表示され、確認を通ったまま古い値が送られる。入力の直後にボタンを押すときは、先にその欄からフォーカスを外し、値が変わったら押さずに、その事実を Jev に伝えて選び直す(`src/agent/flow/leave.ts`)。候補一覧やポップアップを持つ欄は外さない。

### 全体の流れ

3段に分けて描く。破線の角丸は飛び先で、「①へ」は「①から」に続く。青は Jev、橙はホスト、黄はブラウザ、灰はコード。

1段目: プランニングとプラン実行

```mermaid
---
config:
  layout: elk
---
flowchart TD
    U([ユーザの指示]) --> PH1["PH1 ホスト: browser_do goal url"]
    F6([⑤ 再プランニングから]) --> PH2["PH2 ホスト: チェックリストを書く / 編集する<br/>completed_items values"]
    F2([① プラン実行から]) --> ERB{"ERB 次の動作を決める（ステップの前）<br/>述語のチェック項目を評価 → 全チェック項目済みか → チェックリストの停止条件 → 共通の停止条件"}
    PH1 --> PB1["PB1 ページを開く"]
    PB1 --> PRN{"PRN 次の動作を決める<br/>チェックリストが必要か（MCPの新規セッション初回でPlaybookが一致 / チェック項目なし / チェック項目が不正）<br/>数値の欄に value があるか"}
    PRN --> Enp([needs_plan]) --> PR1["PR1 画面の概要と書式を返す needs_plan"]
    PR1 --> T6a([⑤ 再プランニングへ])
    PH2 --> PBA
    PRN -- 不正が3回目 --> PI([plan_invalid])
    PRN --> Env([needs_value]) --> T6b([⑤ 再プランニングへ])
    PRN --> Epe([plan_exec]) --> T2i([① プラン実行へ])
    ERB --> Ebd([done]) --> T7a([⑥ DONEへ])
    ERB --> Ebc([stop_checklist]) --> T5a([④ 免除提案へ])
    ERB --> Eba([stop_attempt]) --> EJV["EJV STUCKのとき Jev: Vision と回復"]
    EJV -- 続行 --> T2a([① プラン実行へ])
    EJV -- 停止 --> T5b([④ 免除提案へ])
    ERB --> Ebs([step]) --> T3b([② ステップ実行へ])
    PBA["PBA 同じページのまま計画を更新<br/>url が今と違うか restart なら開き直す"] --> PRN
    subgraph SG1["プラン実行"]
        F2
        ERB
        EJV
        Ebd
        Ebc
        Eba
        Ebs
        T7a
        T5a
        T5b
        T2a
        T3b
    end
    subgraph SG0["プランニング"]
        U
        F6
        PH1
        PH2
        PB1
        PRN
        PR1
        PBA
        PI
        Enp
        Env
        Epe
        T6a
        T6b
        T2i
    end
    classDef jev fill:#cfe2ff,stroke:#1f6feb,color:#000
    classDef host fill:#ffe0b2,stroke:#e65100,color:#000
    classDef browser fill:#fff9c4,stroke:#f9a825,color:#000
    classDef logic fill:#eceff1,stroke:#607d8b,color:#000
    class PH1,PH2 host
    class EJV jev
    class PRN,PR1 logic
    class PB1,PBA browser
    class ERB logic
    classDef jump fill:none,stroke:#888,stroke-dasharray:4 3
    classDef event fill:#fff,stroke:#333,stroke-width:2px
    class Enp,Env,Epe,Ebd,Ebc,Eba,Ebs,PI event
    class F2,F6,T7a,T2a,T3b,T5a,T5b,T6a,T6b jump
```

2段目: ステップ実行

```mermaid
---
config:
  layout: elk
---
flowchart TD
    F3([② ステップ実行から]) --> SRF{"SRF 次の動作を決める（チェック項目）<br/>host / human のチェック項目 → 着手可の数 → compare / collect か"}
    SRF --> Efh([hand_to_host read_ready read_focus]) --> SHR["SHR ホストが実施する"]
    SRF --> Efu([hand_to_human]) --- Sp1[" "] --> T4g([③ 中断報告へ])
    SRF --> Efp([pick_item]) --> SJK["SJK Jev: チェック項目の質問"]
    SJK --> T3([② ステップ実行へ])
    SRF --> Efa([ask_jev 全チェック項目済みで数値が食い違う場合を含む]) --> SJJ["SJJ Jev: 操作 対象 値 done_ID 確定ボタンか<br/>リクエストは最大2回"]
    SRF --> Efs([stop]) --- Sp2[" "] --> T5c([④ 免除提案へ])
    SRF --> Efr([restart ページが変わった]) --- Sp3[" "] --> T2b([① プラン実行へ])
    SJS -- 底まで到達 --> T2c([① プラン実行へ])
    SJS -- 途中で停止 --> T4a([③ 中断報告へ])
    SRF --> Efc([scan]) --> SJS["SJS Jev: スキャン"]
    SJJ --> SRD{"SRD 選んだもの"}
    SRD --> Ecd([chose_done]) --> SRV["SRV 未完了のチェック項目か数値の食い違いが残るか<br/>本文由来は Jev Vision で確認"]
    SRV -- 残らない --> T7b([⑥ DONEへ])
    SRV -- 残る 2回まで --> T2d([① プラン実行へ])
    SRV -- 残る 3回目 --> T5d([④ 免除提案へ])
    SRD --> Ecn([chose_not_visible]) --> SJZ["SJZ Jev: Vision で探して実行"]
    SJZ --> T2e([① プラン実行へ])
    SRD --> Eco([chose_operate CLICK TYPE_TEXT SELECT HOVER UPLOAD_FILE スクロールなど]) --> SRG["SRG ガード: 値の不足 読み取り専用 繰り返し<br/>値の食い違い（本文由来は Jev Vision で確認） 資格情報 列挙中の確定操作"]
    SBE -- 開いた --> T2f([① プラン実行へ])
    SBE -- 開けない --> T4b([③ 中断報告へ])
    SRD --> Ece([chose_escalate]) --> SJC["SJC Jev: 断るボタンを探す"]
    SRD --> Ecb([chose_blocked]) --> SBE["SBE 行き止まりなら別の入口を開く"]
    SJC -- ある --> SRG
    SJC -- ない --> T4c([③ 中断報告へ])
    SRD --> Ech([chose_needs_human]) --- Sp4[" "] --> T4d([③ 中断報告へ])
    SRG -- この操作だけ拒否 --> T2g([① プラン実行へ])
    SRG -- 通す --> SBX["SBX ブラウザ操作を実行"]
    SRG -- 停止 --> T4e([③ 中断報告へ])
    SBX -- 成功 または画面が変わって未実行 --> T2h([① プラン実行へ])
    SBX -- 不確実 --> SRU["SRU ホストへ返す uncertain<br/>再試行も再計画もしない"]
    SRU --> SHU["SHU ホスト: abandoned で閉じて報告"]
    SHU --> END2([終了 abandoned])
    SHR --> T6d([⑤ 再プランニングへ])
    subgraph SG2["ステップ実行"]
        F3
        SRF
        Efh
        Efu
        Sp1
        Efp
        Efs
        Sp2
        Efr
        Sp3
        Efc
        Efa
        Ecd
        Ecn
        Ecb
        Eco
        Ece
        Ech
        Sp4
        SHR
        SJK
        SJS
        SJJ
        SRD
        SRV
        SJZ
        SBE
        SJC
        SRG
        SBX
        SRU
        SHU
        END2
        T4g
        T3
        T5c
        T2b
        T2c
        T4a
        T7b
        T2d
        T5d
        T2e
        T2f
        T4b
        T4c
        T4d
        T2g
        T4e
        T2h
        T6d
    end
    classDef jev fill:#cfe2ff,stroke:#1f6feb,color:#000
    classDef host fill:#ffe0b2,stroke:#e65100,color:#000
    classDef browser fill:#fff9c4,stroke:#f9a825,color:#000
    classDef logic fill:#eceff1,stroke:#607d8b,color:#000
    class SHU,SHR host
    class SJK,SJS,SJJ,SJZ,SJC jev
    class SRU logic
    class SBX,SBE browser
    class SRF,SRD,SRV,SRG logic
    classDef jump fill:none,stroke:#888,stroke-dasharray:4 3
    classDef event fill:#fff,stroke:#333,stroke-width:2px
    classDef spacer fill:none,stroke:none,color:transparent
    class Sp1,Sp2,Sp3,Sp4 spacer
    class Ecd,Ecn,Ecb,Eco,Ece,Ech,Efh,Efu,Efp,Efs,Efr,Efc,Efa event
    class F3,T7b,T2b,T2c,T2d,T2e,T2f,T2g,T2h,T3,T4a,T4b,T4c,T4d,T4e,T4g,T5c,T5d,T6d jump
```

`SRD` で、操作を伴わない想定外の答えが返ったときは、`blocked` として止まる。

3段目: フォールバックと完了処理

```mermaid
---
config:
  layout: elk
---
flowchart TD
    F5([④ 免除提案から]) --> FJX["FJX Jev: 免除の提案"]
    FJX --> FR2
    F4([③ 中断報告から]) --- Sp5[" "] --> FR2["FR2 止まってホストへ返す"]
    DRR --> DHJ{"DHJ ホスト: 最終判断"}
    DHJ -- 満たしている --> END([終了 完了])
    DHJ -- 不足 --> T6c([⑤ 再プランニングへ])
    FR2 --> T6e([⑤ 再プランニングへ])
    F7([⑥ DONEから]) --> DRR["DRR ホストへ返す done"]
    subgraph SG3["フォールバック"]
        F4
        Sp5
        F5
        FJX
        FR2
        T6e
    end
    subgraph SG4["完了処理"]
        F7
        DRR
        DHJ
        END
        T6c
    end
    classDef jev fill:#cfe2ff,stroke:#1f6feb,color:#000
    classDef host fill:#ffe0b2,stroke:#e65100,color:#000
    classDef browser fill:#fff9c4,stroke:#f9a825,color:#000
    classDef logic fill:#eceff1,stroke:#607d8b,color:#000
    class DHJ host
    class FJX jev
    class DRR,FR2 logic
    classDef jump fill:none,stroke:#888,stroke-dasharray:4 3
    classDef event fill:#fff,stroke:#333,stroke-width:2px
    classDef spacer fill:none,stroke:none,color:transparent
    class Sp5 spacer
    class F4,F5,F7,T6c,T6e jump
```

### 枠とコードの対応

| 枠 | 関数 | 場所 |
| --- | --- | --- |
| PB1 | `firstCall`（`openFirstCall`） | `src/service/do-entry.ts` |
| PBA | `laterCall`（`updateFromHost` → `applySessionUpdates`）、`attemptHandlers.open_page` | `src/service/do-entry.ts`、`do-session.ts`、`do.ts` |
| PRN | `decidePlan`、`decideNextAction` | `src/service/do-entry.ts`、`do-next-action.ts` |
| PR1 | `pauseForPlan`、`planRequest` | `src/service/do-plan-request.ts` |
| ERB | `decideBeforeStep` | `src/agent/flow/stops.ts` |
| EJV | `recoverFromStop` | `src/agent/flow/stops.ts` |
| FJX | `stopWithExemptions`、`suggestExemptions` | `src/agent/flow/stops.ts` |
| SRF、SHR | `decideFocus`、`handOver` | `src/agent/flow/focus.ts` |
| SJK | `pickByJev` | `src/agent/flow/focus.ts` |
| SJS | `runScan` | `src/agent/flow/ask.ts` |
| SJJ | `askJev` | `src/agent/flow/ask.ts` |
| SRD | `decideChoice`、`settleNoAction` | `src/agent/flow/decide.ts` |
| SRV | `concludeDone`（`verifyDone`） | `src/agent/flow/decide.ts`、`src/agent/self-verify.ts` |
| SJZ | `locateByVision` | `src/agent/flow/decide.ts`、`src/agent/vision-fallback.ts` |
| SBE | `concludeBlocked`（`leaveDeadEnd`） | `src/agent/flow/decide.ts`、`src/agent/dead-end.ts` |
| SJC | `concludeEscalate`（`findDecline`） | `src/agent/flow/decide.ts`、`src/agent/decline.ts` |
| SRG、SBX | `perform`（`guardAction`、`executeAction`） | `src/agent/flow/perform.ts` |
| FR2、DRR、SRU | `replyFor` | `src/service/do.ts`、`do-result.ts` |

分岐はすべて「次の出来事」を返す関数と、出来事ごとの処理の表で書いてある。呼び出し全体の表は `src/service/do.ts` の `callHandlers` と `attemptHandlers`、ループの表は `src/agent/flow/events.ts` の `handlers` にある。

### PRN: 次の動作を決める

```mermaid
flowchart TD
    IN([PRN へ入る]) --> S0["S0 編集を適用してチェック項目を検査する"]
    S0 --> S1{"S1 チェック項目が不正<br/>または MCP の新規セッション初回<br/>またはチェック項目がない"}
    S1 -- いいえ --> S4{"S4 目標かチェック項目に数字がある"}
    S1 -- はい --> S2{"S2 チェック項目が不正か"}
    S2 -- いいえ --> OUT1([needs_plan])
    S2 -- はい --> S3{"S3 差し戻しの回数を数えて 3回目か"}
    S3 -- 1・2回目 --> OUT1
    S3 -- 3回目 --> OUT2([plan_invalid])
    S4 -- いいえ --> OUT4([plan_exec])
    S4 -- はい --> S5{"S5 画面に数値の欄があり<br/>その欄の数値の value が plan にない"}
    S5 -- ある --> OUT3([needs_value])
    S5 -- ない --> OUT4

    classDef logic fill:#eceff1,stroke:#607d8b,color:#000
    classDef jump fill:none,stroke:#888,stroke-dasharray:4 3
    class S0,S1,S2,S3,S4,S5 logic
    class IN,OUT1,OUT2,OUT3,OUT4 jump
```

- MCP の新しいセッションの初回は、チェックリストがあればそのまま実行し、なければ `needs_plan` を返す。
- 手順のある承認済みの Playbook が一致したときは、初回のチェックリストを使わず `needs_plan` を返す。手順は `suggested_items` に下書きとして入り、人の手順が抜けないようにする。
- 数値の欄を先に確かめるのは、増減ボタンだけで数を変える画面では、入力の時点で値の不足に気づけないため。

### PH2: 2回目以降の呼び出しを受ける

```mermaid
flowchart TD
    H["PH2 ホスト: checklist / checklist_edits / completed_items / values / restart などを送る"] --> L0["L0 編集を適用してチェック項目を検査する"]
    L0 --> L1{"L1 チェック項目が不正か"}
    L1 -- はい --> L1b["L1b チェック項目は取り込まない 今のチェックリストを残す"]
    L1 -- いいえ --> L2["L2 チェックリストを置き換える 済みの出来事型と host / human は引き継ぐ 差し戻しの回数を0にする"]
    L1b --> L3
    L2 --> L3["L3 values / files / goal / note / allow_controls を更新する"]
    L3 --> L4{"L4 restart か"}
    L4 -- はい --> L5["L5 試行を1つ進める 最大3回を超えるとエラー 判断回数を0にする"]
    L4 -- いいえ --> L6
    L5 --> L6["L6 human_done と completed_items を反映する"]
    L6 --> L7["L7 画面の設定と表示の設定を更新する"]
    L7 --> OUT([PRN へ])

    classDef host fill:#ffe0b2,stroke:#e65100,color:#000
    classDef logic fill:#eceff1,stroke:#607d8b,color:#000
    classDef jump fill:none,stroke:#888,stroke-dasharray:4 3
    class H host
    class L0,L1,L1b,L2,L3,L4,L5,L6,L7 logic
    class OUT jump
```

`checklist_edits` は、編集を適用した後の全体を検査する。不正なら、前のチェックリストを残して理由を返す。

### ERB: ステップの前に決める

```mermaid
flowchart TD
    IN([ERB へ入る]) --> B0{"B0 チェックリストがある"}
    B0 -- いいえ --> B4
    B0 -- はい --> B1["B1 述語のチェック項目を評価する"]
    B1 --> B2{"B2 全チェック項目済み かつ 数値の食い違いなし"}
    B2 -- はい --> OUTa([done])
    B2 -- いいえ --> B3{"B3 チェックリストの停止条件<br/>済みが8手増えない / 同じチェック項目を3回選んだ / 着手可がなくなった"}
    B3 -- 当たる --> OUTb([stop_checklist])
    B3 -- 当たらない --> B3b["B3b 反復を数える"]
    B3b --> B4{"B4 共通の停止条件<br/>画面が3回変わらない / スクロールや操作の繰り返し / 予算"}
    B4 -- 当たる --> OUTc([stop_attempt])
    B4 -- 当たらない --> OUTd([step])

    classDef logic fill:#eceff1,stroke:#607d8b,color:#000
    classDef jump fill:none,stroke:#888,stroke-dasharray:4 3
    class B0,B1,B2,B3,B3b,B4 logic
    class IN,OUTa,OUTb,OUTc,OUTd jump
```

### SRF: 進める項目を決める

```mermaid
flowchart TD
    IN([SRF へ入る]) --> F1{"F1 Jev のチェック項目の答えを受けたか"}
    F1 -- ページが変わっていた --> OUTr([restart])
    F1 -- はい --> F6
    F1 -- いいえ --> F2{"F2 チェックリストがあり 未完了のチェック項目がある"}
    F2 -- いいえ --> OUTa([ask_jev チェック項目なし])
    F2 -- はい --> F3{"F3 着手可のチェック項目に host / human / read がある"}
    F3 -- host --> OUTh([hand_to_host])
    F3 -- human --> OUTu([hand_to_human])
    F3 -- read --> OUTd([read_ready])
    F3 -- なし --> F4{"F4 着手可の数と Jev に聞けるか"}
    F4 -- 1つ --> F7
    F4 -- 2つ以上で聞ける --> OUTp([pick_item])
    F4 -- 聞けない --> F6
    F6{"F6 チェック項目を整える<br/>着手可でなければ最初の着手可 / 選べなければ停止"} -- 選べない --> OUTs([stop])
    F6 -- 選べた --> F7{"F7 チェック項目の種類"}
    F7 -- read --> OUTf([read_focus])
    F7 -- compare / collect --> OUTc([scan])
    F7 -- それ以外 --> OUTj([ask_jev チェック項目つき])

    classDef logic fill:#eceff1,stroke:#607d8b,color:#000
    classDef jump fill:none,stroke:#888,stroke-dasharray:4 3
    class F1,F2,F3,F4,F6,F7 logic
    class IN,OUTr,OUTa,OUTh,OUTu,OUTd,OUTp,OUTs,OUTf,OUTc,OUTj jump
```

着手可の項目が1つなら、Jev への項目の質問を省く。2つ以上のときだけ、操作の質問の前に「どの項目を進めるか」を聞く。項目の質問の間にページが変わったら、答えを捨てて最初からやり直す。

### 呼び出しの順序

```mermaid
sequenceDiagram
    participant Host as ホスト LLM
    participant Wh as wiz-browser コード
    participant Jev as Jev
    participant Br as ブラウザ

    rect rgb(255, 224, 178)
        Host->>Wh: S1 do goal url
    end
    Wh->>Br: S2 ページを開く
    rect rgb(255, 224, 178)
        Wh-->>Host: S3 needs_plan 画面の概要と書式
        Host->>Wh: S4 do checklist values
    end
    loop 未完了のチェック項目か数値の食い違いがある間 ホストは介さない
        Wh->>Wh: S5 述語で評価 停止条件を確認
        Note over Wh: 着手可に host / human のチェック項目があればここで返す
        opt 着手可が2つ以上
            rect rgb(207, 226, 255)
                Wh->>Jev: S6 チェック項目の質問
                Jev-->>Wh: 選んだチェック項目
            end
        end
        alt チェック項目が compare / collect
            rect rgb(207, 226, 255)
                Wh->>Jev: S7 スキャンの質問を繰り返す
                Jev-->>Wh: 候補の番号
            end
            Wh->>Br: S7b スクロール もっと見るを押す
        else それ以外
            rect rgb(207, 226, 255)
                Wh->>Jev: S8 操作 対象 値 done_ID 最大2回
                Jev-->>Wh: 番号と確率
            end
            Wh->>Wh: S9 ガード
            opt 本文由来の数値不一致を止めるとき（未確認の画面状態だけ）
                rect rgb(207, 226, 255)
                    Wh->>Jev: S9b Vision で視覚上の一致を確認
                    Jev-->>Wh: MET / NOT_MET / UNKNOWN
                end
            end
            Wh->>Br: S10 操作を実行
            Br-->>Wh: 新しいページ
        end
    end
    rect rgb(255, 224, 178)
        Wh-->>Host: S11 結果 済みと未完了のチェック項目 画面の本文
        Host->>Host: S12 最終判断
    end
```

### 項目の状態

```mermaid
stateDiagram-v2
    [*] --> 待ち: 前提が未充足
    [*] --> 着手可: 前提が充足
    [*] --> 済み: 開始時に述語が成立 または引き継ぎ
    待ち --> 着手可: 前提が済みになった
    待ち --> 済み: 達成条件が成立 前提は見ない
    着手可 --> 待ち: 前提の状態型が戻った
    着手可 --> 済み: 達成条件が成立
    済み --> 着手可: 状態型が未達に戻った
    済み --> 待ち: 状態型が戻り前提も未充足
    着手可 --> [*]: ホストがチェック項目を外す
    待ち --> [*]: ホストがチェック項目を外す
    済み --> [*]
```

済みの扱いは次のとおり。

| 種類 | 判定 | 済みの後 |
| --- | --- | --- |
| 述語の状態型 | 毎回コードが評価 | 画面が戻れば未完了に戻る |
| 自然文の状態型 | Jev が次のステップの質問で答える | ページが変わると、もう一度判定する |
| 出来事型 | 一度達成と判定されたら固定 | チェックリストを書き直しても、同じ ID なら持ち越す |
| `actor: host` / `human` | ホストが `completed_items` で知らせる | 持ち越す。知らせられるのは、着手可になって返された項目だけ |

### 入力値

```mermaid
flowchart TD
    A["needs_plan: 画面の入力欄の一覧を返す"] --> B["ホスト: ユーザの指示から values を作る 足りない値はユーザに質問"]
    B --> C["Jev: 入力欄ごとに values から番号を選ぶ"]
    C --> D{"合う値がある"}
    D -- ある --> E["ホストの文字列を入力"]
    D -- NONE --> F["NEEDS_VALUE: 今の画面で足りない欄をすべて返す"]
    F --> G["ホスト: values をまとめて更新 足りない値はユーザに質問"]
    G --> C
```

値はホストが `values`（ラベルと文字列）で渡し、Jev は欄に合う値の番号だけを選ぶ。2回目以降は、同じラベルの値を上書きし、新しいラベルを足す。指示に根拠のない値は推測せず、ユーザーに聞く。パスワードは `values` に入れない。

### 停止条件

ループは、コードの条件で必ず終わる。

| 条件 | 値 | 結果 |
| --- | --- | --- |
| 実行した操作 / Jev の判断 | 1回の試行で30 / 60 | `budget` |
| 続けて画面が変わらない操作 | 3回 | `stuck` |
| 上下のスクロールの往復、同じ操作の反復 | コードで検出 | `stuck` |
| 済みの項目が増えないステップ | 8回 | `stuck`、免除の提案 |
| 同じ項目を選んでも済まない | 3回 | `stuck`、免除の提案 |
| 着手可の項目がない | 2回 | `stuck`、免除の提案 |
| 未完了があるのに `DONE` を選ぶ | 2回まで差し戻し、3回目 | `stuck`、免除の提案 |
| 不正なチェックリスト | 3回目 | `plan_invalid` |
| 試行（`restart`） | 3回 | エラー。セッションを `blocked` で閉じる |

`stuck` で止まる前に、条件が合えば視覚フォールバックを試す。同じ URL では2回まで。

## 設計の判断

### 初回のチェックリストは受け付ける

| 案 | 内容 | 結果 |
| --- | --- | --- |
| A | 初回は必ず画面の概要と書式を返し、送り直させる | 不採用。ホストは初回からチェックリストを送ることが多く、1往復が無駄になる |
| **B** | 初回のチェックリストはそのまま実行し、なければ概要と書式を返す | **採用**。画面を見ずに書いた項目が合わなければ、停止してから直す |
| C | B に加え、Playbook が一致しても受け付ける | 不採用。手順にある人の確認が、ホストの項目で抜ける |

### 項目の質問は、2つ以上あるときだけ先に聞く

1つのリクエスト内の質問は並行に答えられ、ほかの質問の答えを見られない。項目の答えを操作の選択に効かせるには、先に分けて聞く必要がある。

| 案 | 聞き方 | 結果 |
| --- | --- | --- |
| X | 項目と操作を同じリクエストで聞く | 不採用。操作の答えが項目の答えを前提にできない |
| **Y** | 着手可が2つ以上のときだけ、項目を先に聞く | **採用**。1つのときは呼び出しが増えない |
| Z | 項目を聞かず、操作の質問だけにする | 不採用。どの項目を進めた操作か分からない |

### Jev に最終確認を聞かない

未完了の項目が残るとき、「指示全体を満たしているか」を Jev に聞き直す案は採らない。

- `DONE` を選んだ時点で、Jev はすでにそう判断している。同じモデルに同じ画面を見せても、独立した確認にならない。
- 未完了の項目を述語と項目ごとの質問で評価し直せば、満たされている項目は済みになる。
- 残った項目が不要かどうかを決められるのはホストだけなので、Jev の答えがあっても返す先は変わらない。

代わりに、停止時に「免除してよさそうな項目」を Jev に聞き、助言として返答に付ける。外すかどうかはホストが決める。

### 済みの出来事を実行し直さない

出来事型の項目は、画面から証拠が消えても済みのまま残す。「実行して画面が変われば済み」とはしない。1項目に複数の操作が要ることがあり、最初の操作で済みにすると誤るためである。

### 計画の見直しは差分で送る

再計画のたびに全文を送る方式では、ホストの出力が増えた（下の測定）。そのため `checklist_edits`（`upsert`、`remove`、`exempt`）を用意し、返答も変化した分を中心にした。

### 入力値は呼び出しで渡し、セッションが持つ

| 案 | 内容 | 結果 |
| --- | --- | --- |
| **A** | 呼び出しで渡し、差分で更新する | **採用** |
| B | CSV や JSON のファイルを読む | 不採用。ファイルに個人情報が残り、置き場所と寿命の規則が要る |
| C | ユーザーごとの台帳を保存する | 不採用。個人情報を持たない方針に反する |
| D | 値の更新専用の呼び出しを足す | 不採用。A の差分で足りる |

### 数値不一致の確認はフォーム欄と本文を分け、本文由来は Vision を使う

入力欄（`TYPE_TEXT` / `SELECT`）の `value` はコードで確実に比較できるが、星評価やスライダーのように選択状態を色やアイコンで表す UI では、ページ本文から拾った数値が実際の選択値と食い違うことがある。単語リスト（増減ボタンの語や記号）で例外を並べる方式は、サイトや言語・UI の種類が変わると外れやすい。

そのため数値ガードでは、次の2段に分ける。

- フォーム欄由来の不一致は、DOM の値で決定的に比較する（Vision は呼ばない）。
- 本文由来の不一致で操作や `DONE` を止める直前だけ、表示範囲の JPEG を Jev Vision（`verifyVisualClaims`）に渡し、`MET` なら誤検出として通す。結果は同じ画面状態の間だけキャッシュし、繰り返し呼ばない。

### 集計はホストが行う

ホストはページを操作しない。操作するのは Jev（と `human` の項目のユーザー）だけで、ホストがするのは計画、読み取り、集計、完了確認である。

合計や比較の計算は `actor: host` の項目にする。wiz-browser は一覧を集めて返し、計算結果は `values` で受け取る。一覧の完全性は、スキャンの読み込み件数と停止理由で判断し、底まで着かなかったスキャンでは項目を済みにしない。

## 根拠になった測定

成功は、どれもタスクの `verify()` で数えた。

| 比べたもの | 条件 | 結果 |
| --- | --- | --- |
| 任意の手順をホストが渡すか | 41回 | 渡したのは1回 |
| 手順の分割を強制する | 41タスク、各1回 | Sonnet 39 → 35、Haiku 38 → 37。悪化 |
| 値と繰り返しのガードを足す | 41タスク、各1回 | Haiku 33 → 37、Sonnet 37 → 39 |
| 再計画で全文を送る | 41タスク | 編集を伴う再呼び出し 8 → 75回、ホストの思考トークン 74,788 → 113,360（+52%） |
| `checklist_edits` の利用 | `browser_do` 64回 | 31回で使われた。入力トークンの削減は確認できていない |

1タスクの結果は、同じ条件でも ±0.48 ほどばらつく。各1回の比較では、1〜2件の差を改善や悪化と見なさない。

## 制限と未確認の点

- 8ステップ、3回、2回という停止の値は仮置きで、値を変えた比較はしていない。
- 自然文の達成条件は、操作の次のステップで判定するため、1ステップ遅れる。述語で書ける条件は述語で書くほうが速く確か。
- 項目の質問を省いた場合（案 Z）との成功率の比較は、していない。
- `exempt_items` は記録するだけで、未完了の項目があっても `done` で閉じられる。止めるのは研究用のガードだけである。
