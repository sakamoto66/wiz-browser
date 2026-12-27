# 計画と実行ループの設計

日本語 | [文書の案内](../README.md)

## 目的と範囲

`browser_do` は 1 回の呼び出しで即座にセッションを開き（または継続し）、4 層アーキテクチャのエージェントループ（`src/agent/loop.ts`）で目標状態まで進める。ホストは `goal`・`url`（または `playbook`）・必要な `values` / `checks` を渡すだけでよく、画面ごとの操作選択・決定論走査・知覚・調停・（設定時の）軽量補助を内部ループが担う。

この文書は、`browser_do` の入口処理、4 層ループのステップ順序、各層の判断ロジック、停止条件を扱う。引数と返り値は [ツールのリファレンス](../reference/tools.ja.md)、facts と手順書の渡し方は [学習](learning.md) を参照。

## 設計（今の実装）

### 呼び出しからループ開始まで

```mermaid
flowchart TD
    U([ホスト: browser_do]) --> E{"session あり？"}
    E -- なし --> FC["firstCall: Playbook / SiteProfile 照合<br/>openNewSession: ブラウザ起動・開始 URL 開く<br/>facts と steps（notes）・checks を Plan に注入"]
    E -- あり --> LC["laterCall: applySessionUpdates<br/>values / files / goal / checks / note / restart / human_done を反映"]
    FC --> DS["driveSession: ドライバ接続・Policy 準備"]
    LC --> DS
    DS --> RA["runAgent: 4層ループ（最大 30 操作 / 60 判断 / 180 秒）"]
    RA --> RF["replyFor: facts 更新・delta 生成・返答構築"]
    RF --> CL{"close: true かつ status == done？"}
    CL -- はい --> SC["executeSession close（unconfirmed: true）"]
    CL -- いいえ --> RET([DoResult をホストへ返す])
    SC --> RET
    classDef host fill:#ffe0b2,stroke:#e65100,color:#000
    classDef browser fill:#fff9c4,stroke:#f9a825,color:#000
    classDef logic fill:#eceff1,stroke:#607d8b,color:#000
    class U,RET host
    class FC,DS browser
    class E,LC,RA,RF,CL,SC logic
```

- `firstCall` / `laterCall`（`src/service/do-entry.ts`）は即座に `Plan` を確定し、ループを起動する。
- `restart: true` は試行（`attempt`）を 1 つ進め（最大 3 試行）、`decisions` を 0 に戻す。同じページに留まった `note` 付き再呼び出しでは `whole_urls` に現在 URL を記録する。

### 4 層エージェントループの全体像

1 ステップの実行順は `runAgent`（`src/agent/loop.ts`）に固定されている。

```mermaid
flowchart TD
    S0["0. 中断確認・180秒上限・stopReason（guards.ts）"] -->|"停止（STUCK以外）"| END_G([finish])
    S0 -->|"STUCK"| REC["recoverStuck（Layer 4 診断/再計画 → Vision）"]
    REC -->|"回復"| S0
    REC -->|"不能"| END_S([STUCK])
    S0 -->|"続行"| OBS["1. 鮮度確認・必要時 observe()・証拠収集"]
    OBS --> L1["2. Layer 1: diff・候補構築（最大34）・extractDomFacts"]
    L1 --> DE{"操作可能要素 0 件<br/>かつ未実行？"}
    DE -- はい --> LDE["DeadEnd.leaves(): 同オリジンのホーム/親へ退避"]
    LDE --> S0
    DE -- いいえ --> L3A["3. Layer 3a: evaluateFastPath（0-Jev 決定論規則）"]
    L3A -->|"確定停止 / 再観測 / 単発操作"| S0
    L3A -->|"未処理"| L3S["4. Layer 3a: runDeterministicScans<br/>（auto-scan / paginated-section）"]
    L3S -->|"完了 / 再観測"| S0
    L3S -->|"未適用"| L4R{"5. hostless の呼び出し？<br/>step 5/10・停滞2回・URL再訪3回"}
    L4R -- "already_has_answer"| FIN([finalizeDone + extractStructured])
    L4R -- "続行 / 未設定"| L2Z{"6. usable > 34 かつ<br/>scoreZones あり？"}
    L2Z -- はい --> SZ["Layer 2 Stage-1: scoreZones → 候補再選定"]
    L2Z -- いいえ --> L2P
    SZ --> L2P["7. Layer 2: policy.perceive（1回並列 Jev 呼出）"]
    L2P --> L3B["8. Layer 3b: decideWithArbiter"]
    L3B -->|"done"| VC{"verifyChecks あり？"}
    VC -- "PASS / なし" --> FIN
    VC -- "FAIL（2回まで再試行）" --> S0
    L3B -->|"vision_fallback"| VF["VisionFallback.recover（最大2回/URL）"]
    L3B -->|"decline"| DEC["Decline.choose → 実行 / 停止"]
    L3B -->|"needs_value"| NV["Layer 4 synthesizeValues → 不可なら NEEDS_VALUE"]
    L3B -->|"stuck"| REC
    L3B -->|"act"| EX["9. 実行: readOnly検査 → intoView → Browser.act → blur検証 → state更新"]
    EX --> S0

    classDef jev fill:#cfe2ff,stroke:#1f6feb,color:#000
    classDef host fill:#ffe0b2,stroke:#e65100,color:#000
    classDef browser fill:#fff9c4,stroke:#f9a825,color:#000
    classDef logic fill:#eceff1,stroke:#607d8b,color:#000
    class SZ,L2P,VF,DEC jev
    class NV host
    class OBS,LDE,EX browser
    class S0,REC,L1,DE,L3A,L3S,L4R,L2Z,L3B,VC,FIN,END_G,END_S logic
```

### Layer 1: 決定論 Pre-Facts・差分・候補選定・`blur` 検証

- **前後差分（`src/agent/facts/diff.ts`）**: `computeLastActionDiff` が直前の観察と現在のページを比べ、`urlChanged`・`titleChanged`・`pageChanged`・`tabsDelta`・`newlyAppearedSigs`（`HOVER` 等で新しく現れた要素）・`disappearedSigs` を算出する。
- **状態スコープ記憶（`src/agent/state.ts`）**: `AgentState.noteStepDiff` は、操作で画面が変わらないか新要素が出ない限り `noEffectCount[sig]` と `consecutiveNoChange` を増やす。画面変化または新要素出現があった瞬間に `noEffectCount` と `consecutiveNoChange` と `stuckHint` をリセットし、別画面の失敗を引きずらない。
- **9 ゾーン分類と候補選定（`src/agent/facts/candidates.ts`）**: `buildAllUsableCandidates` は `wait` と `Skip to ...` リンクを除き、巨大な `<select>` の選択肢を目標語・構造語・最大 2 件の代表例に圧縮する。`classifyZone` は全操作を `HEADER_SEARCH`・`CATEGORY_MENU`・`SIDEBAR_FILTERS`・`TOOLBAR_SORT`・`ACCOUNT_ORDERS`・`FORMS_INPUTS`・`PAGINATION_TABS`・`MAIN_CONTENT`・`FOOTER` の 9 ゾーンに分類し、`selectBalancedCandidates` がフォーム欄・新出要素（`newlyRevealed`）・ソート部品・目標語一致・ゾーン重みに基づいて最大 34 候補を選ぶ。
- **事前事実抽出（`src/agent/facts/dom-facts.ts`）**: `extractDomFacts` が以下を `StepFacts` として構築し、Layer 2（Jev）と Layer 3（Arbiter）の双方へ渡す。
  - `numericTarget`: 数量欄（`quantity` / `qty`）の現在値と、ゴールが求める数量との差分・到達判定（`targetReached`）。
  - `dateFacts`: 入力欄の `placeholder` / `pattern` から書式（`YYYY-MM-DD`・`DD/MM/YYYY`・`MM/DD/YYYY`・日本語日付）を検出し、目標日付の整形例（`formattedTarget`）と現在値との一致を提示する。
  - `scrollRegions` / `disabledSubmitWithScroll`: 無効化された送信ボタンと内側スクロール領域の残り量（`remainingBelowPx`）。
  - `unsubmittedSearch`: 検索欄への入力後、検索ボタン押下前であることを示す。
  - `activeDialog` / `signInGate` / `unseenCanvases` / `unseenFrames` / `tabsCount` / `documentBottomExcerpt`（`scrollHeight >= 4000` かつゴールが末尾・Appendix に言及する場合）。
  - `needsReviewsTab` / `needsAscendingToggle`: ゴールがレビューや昇順を求めるのに未達成のとき true。
- **入力後 `blur` 検証（`src/agent/blur-verify.ts`）**: `FILL` 実行直後に `blurVerifyAfterFill` を走らせ、入力がページ側スクリプトで元に戻る（ステッパー連動欄など）場合にすぐ検知する。
  - `combobox`・`aria-autocomplete`・`aria-haspopup`・`aria-controls`・`aria-expanded`・`datalist` 付き欄はポップアップが閉じないよう `blur()` をスキップする。
  - パスワード欄の値は読まない。
  - 値が元に戻っていた場合、`revertedFillLabels` に登録し、メトリクス `blur_revert` を記録する。以後、Arbiter が当該欄への再入力に `-6.0` を課し、増減ボタン等へ切り替わる。

### Layer 2: Jev 並列 `score`/`noul` 知覚・2 段階ゾーンルーティング・Vision

- **2 段階ゾーンルーティング（`scoreZones`、`routeZonesIfLarge`）**: 利用可能な候補が 34 件を超える場合、`buildZoneQuestions` で 9 ゾーンの要約に対する `type: "score"` 質問（0〜4 点）を Jev に送り、ゾーン重み（Layer 4 の `recommended_zone` があれば +1.5 加算）を使って上位 34 候補を再選定する。`zone_route` メトリクスを記録する。
- **1 回の並列知覚（`perceive`、`src/policies/perception.ts`）**: `buildPerceptionRequest` が 1 回のリクエストに以下の質問を束ねる。
  - `goal_done`（`noul`）: 現在の画面がゴールの全要件をすでに満たしているか。
  - `has_blocker`（`noul`）: ダイアログ・CAPTCHA・サインイン障壁等が進捗を止めているか。
  - `sc_<key>`（`score`、0〜4 点）: 各候補が今の最適な一手かどうか。
  - `dest_<key>`（`noul`、条件付き）: ゴールが破壊的操作を許していないのに削除・サインイン系の語を含む候補、または `doNotSubmit` 指定時に送信系語を含む候補にだけ付与する。
  - `fill_value` / `upload_file`（`choice`、条件付き）: 候補に `fill` / `upload` があり、対応する `values` / `files` があるときだけ付与する。
- **トークン予算制御（`src/policies/jev-fit.ts`）**: `TOKEN_BUDGET = 24,000` トークン（および Jev 側の質問要素上限）を超える場合は、末尾の低優先度候補の削除と本文の短縮を行って収める。Jev がサイズ超過エラーを返した場合は予算を縮小して再計算する。
- **オンデマンド Vision（`src/agent/vision-fallback.ts`）**: `unseenCanvases > 0` かつ DOM 候補スコアが低い（`< 2.2`）場合、または `STUCK` 回復時にのみ、表示範囲の JPEG を 1 枚 Jev Vision（`locateBox`）へ送る（同一 URL あたり最大 2 回）。受け取った正規化座標の中心を `inspectPoint` で調べてから `Browser.act` に渡し、`read_only` 検査もそのまま適用する。

### Layer 3: Fast-Path・決定論スキャナ・Arbiter

- **Fast-Path（`src/agent/fast-path.ts`）**: Jev 呼び出し前に 0-Jev で以下を判定する。
  1. **明示停止条件**: ゴール内の `Stop when ... is shown` が 2 ステップ目以降で画面本文に一致したら即 `GOAL_REPORTED`。
  2. **サインイン障壁**: `facts.signInGate` が真で、開始 URL と違うページにいるときは、goal に無関係な別の用事があるかを Jev の `noul` に聞き（`asksSeparateJobs`、0.7 以上、1 試行に 1 回）、あれば開始 URL へ戻す。壁へ進んだ操作（種類とラベル）は、この試行では Arbiter が却下する（`walledSigs`）。以後の `goal_done` は「サインインが要る部分を除いて」聞き、完了の詳細にはサインインしなかったページを書く（`withSkipped`）。それ以外は即 `NEEDS_HUMAN` で返す。
  3. **新規タブ自動切替**: 直前よりタブ数が増え、`tab` 操作が存在する場合は自動で最新タブへ切り替える（`read_only` 確認付き）。
  4. **無効送信ボタン用スクロール**: `disabledSubmitWithScroll` かつ残りスクロール可能な単一領域がある場合、その `scroll_element` を実行する。
- **走査結果からの回答（`src/agent/scan-evidence.ts`）**: レビューの走査後、Helper LLM がある場合は、1 件ずつ「goal が尋ねているレビューか」を Jev の `noul` に聞く（20 件ずつ）。確率 0.5 以上の件だけを抽出の材料にし、同じページの本文は材料から外す。0 件か全件なら、走査結果と本文をそのまま渡す。あわせて「goal が求める答えは投稿者名だけか、題名だけか」を Jev に聞き、片方だけが 0.7 以上なら、該当レビューのその値をコードが写して回答にする（Helper LLM の抽出は通さない。キー指定のオブジェクトを求める goal は除く）。`review_match` イベントを記録する。注文履歴の走査後は、「goal が最新の注文1件だけを対象にし、条件がないか」と「状態・日付・金額を答えるだけで、開いたり変えたりしないか」を Jev に聞き、両方が 0.7 以上なら、履歴の先頭行だけを材料にしてその場で回答する（履歴は新しい順という前提。`latest_order` イベントを記録する）。
- **長いページの検索（`src/agent/find.ts`）**: 観測に入る画面外の操作には上限があるので、画面より下の操作対象（名前と周囲の文字で 1 件、最大 5,000 件）が 200 件を超えるときは、ゴールと共通する語で順位を付ける（少数の行にしかない語ほど重い）。1 位が 1 画面の中に決まれば、そこへスクロールする。共通する語がないときは全行、同点が離れているときは同点の行（最大 80 件）を、40 行ずつ最大 8 並列で Jev の `noul` に聞く。確率が 0.5 未満か、近い確率（差 0.1 以内）の行が 1 画面より離れていれば移動しない。行うのはスクロールだけで、押すかどうかは通常の判断に任せる。同じ URL とゴールでは 1 試行に 1 回だけで、`find` イベントを記録する。
- **0-Jev 決定論スキャナ（`src/scans/auto-scan.ts`、`paginated-section.ts`）**:
  - `auto-scan.ts`: 走査できる一覧のあるページで、`goal` だけを state にした Jev の `noul` に一度だけ聞く（`src/agent/goal-intent.ts` の `askedScan`、0.7 以上）。「いちばん安い項目を押して選ぶ」なら最安走査（価格以外の条件がある goal は 0.5 以上で除く）、「条件に合う項目をすべて挙げる」と「回答を送る」の両方なら収集走査。語の一致は使わないので、言い換えても同じになる。送信を禁じる goal は聞かずに除く。収集結果が 0 件なら何も送らない。走査そのものは Jev を呼ばずに `observe → refuse → fresh → act` 経路でスクロール・`Show more`・ページ送りを走査し、対象選択または収集結果入力まで完了させる。末尾まで読み切れなかったときは何も押さない。押すか送る走査は実行の前に `plan.scanned` へ記録し、同じ goal の続きの呼び出しでは走らせない（何も押さなかったと分かれば記録を消す。`restart` か別の URL の指定でも消す）。`read_only` 拒否があれば即 `READ_ONLY` で停止する。
  - `paginated-section.ts`: レビュー一覧（`.review-item` と星評価 CSS `%` の数値化）または注文履歴（`.table-wrapper.orders-history`）をページ送りしながら全件収集し、注文履歴では複数ページ走査後に必ず 1 ページ目へ戻す。すべてのページ送り操作は `page.actions` から見つけたアクションを `observe → refuse → fresh → act` で実行する。レビューを読むだけのゴールでは走査完了時に即 `finalizeDone` へ進む。
- **Policy Arbiter（`src/agent/arbiter.ts`）**: `decideWithArbiter` が Layer 2 の知覚と Layer 1 の `StepFacts` / `AgentState` を統合して最終判断（`done` / `act` / `vision_fallback` / `decline` / `needs_value` / `stuck`）を下す。
  - **完了ゲート**: `numericTarget.targetReached`、未送信検索なし、`needsReviewsTab` / `needsAscendingToggle` 偽の前提が揃い、`goalDone >= 0.85`（`numericTarget` ありは `0.88`）なら `done`。
  - **スコア補正**: `doNotSubmit` 違反（`-8.0`）、破壊的リスク `dest >= 0.6`（`-5.0`）、`blur` リバート済み入力（`-6.0`）、同一画面での失敗回数（`-2.5 * failCount`）、既に入力/選択済みの値（`-4.0`）、未送信検索時の検索ボタン加点（`+2.5`）/ 結果リンク減点（`-3.0`）、`needsAscendingToggle` 時の昇順ボタン加点（`+2.5`）、数値目標未達時の確定ボタン減点（`-3.5`）、同一 URL での非反復クリック重複減点（`-1.8`）。
  - **抑止（`-8.0`）**: 同じ画面から 2 回使って戻ってきた操作と、同じページを読み直すだけのリンク（`src/agent/cycles.ts`。画面は URL のクエリを除いた住所・本文・操作の状態で見分ける）。ゴールが頼んでいないカート・ウィッシュリスト・比較・購入・購読の操作。ゴールが番号付きの品名を挙げたときの、番号違いの同じ品。
  - **回数の指定**: goal に 2〜10 の数（数字か英語の数詞）があるときだけ、一度押した操作について「この数がこのボタンを押す回数か」を Jev の `noul` に聞く（`notePressCounts`、0.7 以上、ラベルごとに1試行1回）。その回数までは往復の抑止と重複クリックの減点をしない。回数は画面の変化に関係なく実際に押した数で数え、達したら却下する（`-8.0`）。Vision フォールバックがその操作を指した場合も押さない（`AgentState.barred`。壁へ進んだ操作も同じ）。回数は呼び出しをまたいで持ち越さない。回数のある操作は、指定と押した数を `computed_facts.askedPresses` で Jev に渡す（画面が前と同じに見える押下も数に入る）。Jev がその操作を選んだら、残りの回数は Jev を挟まずに続けて押す（`pressAsAsked`）。押下の間はコードが画面を見て、URL やタブが変わる、ダイアログが出る、新しい操作が現れる、同じ操作が1つに定まらないときは Jev に戻す。押下ごとの鮮度確認は通常どおりで、押し直しはしない。この実行で一度でも画面を変えた操作の押下は、変化なしと操作の繰り返しの停止条件に数えない。
  - **下限と欠損値**: 最高スコア `< 0.5` の場合、`activeDialog` または `hasBlocker >= 0.6` なら `decline`、それ以外は `stuck`。最善候補が `fill` / `upload` で値が解決できない場合は `needs_value` を返す。

### Layer 4: 軽量補助 LLM（`HelperPolicy`）

`src/policies/helper.ts` の `FetchHelperPolicy` は、`browser_do` が `hostless: true` の呼び出しでだけ用意し（`executeDo`。`WIZ_BROWSER_HELPER_API_KEY` または `OPENAI_API_KEY` がなければ拒否）、MCP ホストへの往復なしに自律補完する。

| メソッド | 呼び出し条件 | 役割 |
| --- | --- | --- |
| `synthesizeValues` | `Arbiter` が `needs_value` を返したとき（`password` 欄は除外） | 画面文脈・`placeholder`・`pattern`・`dateFacts` から正確な入力値を合成。メール形式の値と、氏名・電話・住所などの欄の値は、goal・画面の本文・指定値・欄の現在値にあるものだけを使う（`policies/grounded.ts`）。合成できなければ MCP ホストへ `NEEDS_VALUE` を返す |
| `diagnoseStall` | `consecutiveNoChange === 2` または `STUCK` 回復時 | 停滞理由を 1 文で診断し、`recoveryHint` / `STALL_DIAGNOSIS` として次ステップへ渡す |
| `replanMidRun` | ステップ 5 / 10、連続無変化 >= 2、同一 URL 3 回訪問（`step >= 4`）、または `STUCK` 時（1 試行最大 2 回） | 軌道修正戦略と推奨ゾーン（`recommended_zone`）を返す。`already_has_answer: true` で、ゴールが情報を尋ねるだけなら即 `finalizeDone` へ移行 |
| `extractStructured` | 取得系ゴール・レビュー/注文走査・`already_has_answer` の完了時（収集証拠がある場合） | 訪問済みページと走査証拠だけに基づき、`DoResult.extracted`（スカラー配列、またはキー指定時のみオブジェクト配列）を生成する。調べるだけのゴールが問い合わせの本文欄のあるページで値を求められた場合も、文面を作らず送信もせず、ここで回答する |

### 実行前ガード・`verifyChecks`・安全原則

- **鮮度確認と非リトライ**: `Browser.act` 実行直前に `fresh()` を確認する。変更操作の結果が曖昧な `MutationUncertain` ではリトライも再計画も行わず即 `UNCERTAIN` で停止する。
- **`read_only` モード**: `src/agent/readonly.ts` がフォーム送信（非 GET）、アップロード、フォーム外ボタン、視覚クリック（`allow_controls` 許可分を除く）を実行前に拒否する。Fast-Path や 0-Jev スキャナ内でも同じ検査を通す。
- **`checks` ゲート（`verifyChecks`）**: `browser_do(checks)` が指定された場合、Arbiter が `done` を返しても `GOAL_REPORTED` を確定する前に DOM 期待値と `visual:` 検証を実行する。失敗時は戦術ヒント（`tacticalHints`）へ理由を積んでループを続行する（2 回連続拒否で `STUCK`）。

### 停止条件

ループは `src/agent/guards.ts` の `stopReason` と各層の結果によって必ず停止する。

| 条件 | 閾値 | 結果 |
| --- | --- | --- |
| 実行操作数 / Jev 判断回数 / 経過時間 | 1 試行 30 操作 / 60 判断 / 180 秒 | `budget` |
| 連続して画面が変わらない操作（`sinceAnswer(history, attempt).slice(-3)`） | 3 回（`recovery` / `answer` 後または画面変化でリセット） | `stuck`（回復試み後） |
| 上下スクロールの往復、または同一クリック/ホバーの反復 | 6 手（3 往復） | `stuck`（回復試み後） |
| 無変化 `hover` / `scroll` / `scroll_element` の連続 | 2 回 | `stuck`（回復試み後） |
| 不可視要素（canvas/frame）ありの状態で要素未提示が連続 | 2 回 | `stuck`（回復試み後） |
| Arbiter 最高スコアが下限未満 | `< 0.5` | `decline`（解決不可なら `blocked`）または `stuck` |
| `verifyChecks` の連続失敗 | 2 回拒否後の 3 回目 | `stuck` |
| `MutationUncertain` | 発生時即座に停止 | `uncertain` |
| 試行回数上限（`restart: true`） | 3 試行超 | エラー（`blocked` での終了を案内） |
