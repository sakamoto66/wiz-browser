# 計画と実行ループの設計

日本語 | [文書の案内](../README.md)

## 目的と範囲

`browser_do` は 1 回の呼び出しで即座にセッションを開き（または継続し）、3 層のエージェントループ（`src/agent/loop.ts`）で目標状態まで進める。ホストは `goal`・`url`（または `playbook`）・必要な `values` / `checkpoints` を渡すだけでよく、画面ごとの操作選択・決定論走査・知覚・調停を内部ループが担う。

この文書は、`browser_do` の入口処理、3 層ループのステップ順序、各層の判断ロジック、停止条件を扱う。引数と返り値は [ツールのリファレンス](../reference/tools.ja.md)、facts と手順書の渡し方は [学習](learning.md) を参照。

## 設計（今の実装）

### 呼び出しからループ開始まで

```mermaid
flowchart TD
    U([ホスト: browser_do]) --> E{"session あり？"}
    E -- なし --> FC["firstCall: Playbook / SiteProfile 照合<br/>openNewSession: ブラウザ起動・開始 URL 開く<br/>facts と steps（notes）・checks を Plan に注入"]
    E -- あり --> LC["laterCall: applySessionUpdates<br/>values / files / goal / checks / note / restart / human_done を反映"]
    FC --> DS["driveSession: ドライバ接続・Policy 準備"]
    LC --> DS
    DS --> RA["runAgent: 3層ループ（最大 30 操作 / 60 判断 / 180 秒）"]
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
- `restart: true` は試行（`attempt`）を 1 つ進め（最大 3 試行）、`decisions` を 0 に戻す。`restart: true` と同時に `url` が渡された場合はその `url` を、省略時は `start_url` を開く。同じページに留まった `note` 付き再呼び出しでは `whole_urls` に現在 URL を記録する。

### 3 層エージェントループの全体像

1 ステップの実行順は `runStep`（`src/agent/loop.ts`）に固定されている。観測と近道は `loop-observe.ts`、Jev への問い合わせと調停は `loop-judge.ts`、選択の確定と実行は `loop-act.ts` が持つ。

```mermaid
flowchart TD
    S0["0. 中断確認・180秒上限・stopReason（guards.ts）"] -->|"停止（STUCK以外）"| END_G([finish])
    S0 -->|"STUCK"| REC["recoverStuck（Vision）"]
    REC -->|"回復"| S0
    REC -->|"不能"| END_S([STUCK])
    S0 -->|"続行"| OBS["1. 鮮度確認・必要時 observe()"]
    OBS --> L1["2. Layer 1: diff・候補構築（最大34）・extractDomFacts"]
    L1 --> DE{"操作可能要素 0 件<br/>かつ未実行？"}
    DE -- はい --> LDE["DeadEnd.leaves(): 同オリジンのホーム/親へ退避"]
    LDE --> S0
    DE -- いいえ --> L3A["3. Layer 3a: evaluateFastPath（0-Jev 決定論規則）"]
    L3A -->|"確定停止 / 再観測 / 単発操作"| S0
    L3A -->|"未処理"| L3S["4. Layer 3a: runPrePerceptionScans<br/>（auto-scan / paginated-section）"]
    L3S -->|"完了 / 再観測"| S0
    L3S -->|"未適用"| L2Z{"5. usable > 34 かつ<br/>scoreZones あり？"}
    L2Z -- はい --> SZ["Layer 2 Stage-1: scoreZones → 候補再選定"]
    L2Z -- いいえ --> L2P
    SZ --> L2P["6. Layer 2: policy.perceive（1回並列 Jev 呼出）"]
    L2P --> L3B["7. Layer 3b: decideWithArbiter"]
    L3B -->|"done"| VC{"verifyChecks あり？"}
    VC -- "PASS / なし" --> FIN([finalizeDone])
    VC -- "FAIL（2回まで再試行）" --> S0
    L3B -->|"vision_fallback"| VF["VisionFallback.recover（最大2回/URL）"]
    L3B -->|"decline"| DEC["Decline.choose → 実行 / 停止"]
    L3B -->|"needs_value"| NV([NEEDS_VALUE])
    L3B -->|"stuck"| REC
    L3B -->|"act"| EX["8. 実行: readOnly検査 → intoView → Browser.act → blur検証 → state更新"]
    EX --> S0

    classDef jev fill:#cfe2ff,stroke:#1f6feb,color:#000
    classDef host fill:#ffe0b2,stroke:#e65100,color:#000
    classDef browser fill:#fff9c4,stroke:#f9a825,color:#000
    classDef logic fill:#eceff1,stroke:#607d8b,color:#000
    class SZ,L2P,VF,DEC jev
    class OBS,LDE,EX browser
    class S0,REC,L1,DE,L3A,L3S,L2Z,L3B,VC,NV,FIN,END_G,END_S logic
```

### Layer 1: 決定論 Pre-Facts・差分・候補選定・`blur` 検証

- **前後差分（`src/agent/facts/diff.ts`）**: `computeLastActionDiff` が直前の観察と現在のページを比べ、`urlChanged`・`titleChanged`・`pageChanged`・`tabsDelta`・`newlyAppearedSigs`（`HOVER` 等で新しく現れた要素）・`disappearedSigs` を算出する。
- **状態スコープ記憶（`src/agent/state.ts`）**: `AgentState.noteStepDiff` は、操作で画面が変わらないか新要素が出ない限り `noEffectCount[sig]` と `consecutiveNoChange` を増やす。画面変化または新要素出現があった瞬間に `noEffectCount` と `consecutiveNoChange` をリセットし、別画面の失敗を引きずらない。
- **9 ゾーン分類と候補選定（`src/agent/facts/candidates.ts`）**: `buildAllUsableCandidates` は `wait` と `Skip to ...` リンクを除き、巨大な `<select>` の選択肢を目標語・構造語・最大 2 件の代表例に圧縮する。文脈（`ctx`）付きで同一 `(kind, role, label)` が複数並ぶ一覧ボタン群には文書順の順位（`#1`, `#2`, ...）を付与し、ストップワード除外と単語境界マッチ、および可視・先頭項目の優先加点を行う。`classifyZone` は全操作を `HEADER_SEARCH`・`CATEGORY_MENU`・`SIDEBAR_FILTERS`・`TOOLBAR_SORT`・`ACCOUNT_ORDERS`・`FORMS_INPUTS`・`PAGINATION_TABS`・`MAIN_CONTENT`・`FOOTER` の 9 ゾーンに分類し、`selectBalancedCandidates` がフォーム欄・新出要素（`newlyRevealed`）・ソート部品・目標語一致・ゾーン重みに基づいて最大 34 候補を選ぶ。
- **DOM 観測とダイアログ記録（`assets/snapshot/actions.js`、`src/agent/execute.ts`）**: 非モーダルダイアログ上の要素やラベル描画の 1×1 ラジオ（星評価等）も候補として抽出し、入力欄の `required` / `aria-required="true"` を保持する。要素 ID 参照と同一の `aria-label`（Magento 管理画面の `notice-XXXX` 等）は無視して `<label>` を優先する。実行中に自動で閉じたネイティブ `alert()` のメッセージは `DIALOG` 履歴として Jev とホストへ伝える。
- **事前事実抽出（`src/agent/facts/dom-facts.ts`）**: `extractDomFacts` が以下を `StepFacts` として構築し、Layer 2（Jev）と Layer 3（Arbiter）の双方へ渡す。
  - `numericTarget`: 数量欄（`quantity` / `qty`）の現在値と、ゴールが求める数量との差分・到達判定（`targetReached`）。
  - `dateFacts`: 入力欄の `placeholder` / `pattern` から書式（`YYYY-MM-DD`・`DD/MM/YYYY`・`MM/DD/YYYY`・日本語日付）を検出し、目標日付の整形例（`formattedTarget`）と現在値との一致を提示する。
  - `scrollRegions` / `disabledSubmitWithScroll`: 無効化された送信ボタンと内側スクロール領域の残り量（`remainingBelowPx`）。
  - `unsubmittedSearch`: 検索欄への入力後、検索ボタン押下前であることを示す。
  - `activeDialog` / `signInGate` / `unseenCanvases` / `unseenFrames` / `tabsCount` / `documentBottomExcerpt`（`scrollHeight >= 4000` かつゴールが末尾・Appendix に言及する場合）。
  - `needsReviewsTab` / `needsAscendingToggle`: ゴールがレビューや昇順を求めるのに未達成のとき true。
- **入力後 `blur` 検証（`src/agent/blur-verify.ts`）**: `FILL` 実行直後に `blurVerifyAfterFill` を走らせ、`classifyFillOutcome` で結果を5つに分ける（[ページの事実](page-facts.md#4-入力した値が残っているか)）。
  - `combobox`・`aria-autocomplete`・`aria-haspopup`・`aria-controls`・`aria-expanded`・`datalist` 付き欄はポップアップが閉じないよう `blur()` をスキップする。
  - パスワード欄の値は読まない。伏せ字で見えない欄は「不明」で巻き戻しにしない。
  - 文字が同じ「残った」と、数・日付として同じ（`1000`→`1,000`、電話番号の桁区切りの変更を含む）「書式が変わった」は続ける。
  - 入力前の値に戻った・空になった「戻された」は、`revertedFillLabels` に登録し、メトリクス `blur_revert` を記録する。以後、Arbiter が当該欄への再入力に `-6.0` を課し、増減ボタン等へ切り替わる。
  - 第3の値に「直された」欄は続けるが入力済みにしない（値を使用済みにもしない）。`correctedFills` として「欄は X、入力は Y」の事実を Jev へ出し、その欄の候補の説明にも `corrected_from` / `corrected_to` を示す（`REVERTED_ON_BLUR_DO_NOT_TYPE` は付けない）。メトリクス `fill_corrected` を記録する。同じ欄に同じ値を2回入れて2回とも直された場合だけ、2回目からは入力済みにして繰り返さない。数か日付の欄がホストの `values` に対応する場合は、確定操作の前の数値・日付の不一致として止め（`value-guard.ts`）、理由をホストへ返す。文字の欄は止めない。

### Layer 2: Jev 並列 `score`/`noul` 知覚・2 段階ゾーンルーティング・Vision

- **2 段階ゾーンルーティング（`scoreZones`、`routeZonesIfLarge`）**: 利用可能な候補が 34 件を超える場合、`buildZoneQuestions` で 9 ゾーンの要約に対する `type: "score"` 質問（0〜4 点）を Jev に送り、ゾーン重みを使って上位 34 候補を再選定する。`zone_route` メトリクスを記録する。
- **1 回の並列知覚（`perceive`、`src/policies/perception.ts`）**: `buildPerceptionRequest` が 1 回のリクエストに以下の質問を束ねる。
  - `goal_done`（`noul`）: 現在の画面がゴールの全要件をすでに満たしているか。
  - `has_blocker`（`noul`）: ダイアログ・CAPTCHA・サインイン障壁等が進捗を止めているか。
  - `sc_<key>`（`score`、0〜4 点）: 各候補が今の最適な一手かどうか。
  - `dest_<key>`（`noul`、条件付き）: ゴールが破壊的操作を許していないのに削除・サインイン系の語を含む候補、または `doNotSubmit` 指定時に送信系語を含む候補にだけ付与する。
  - `fill_value` / `upload_file`（`choice`、条件付き）: 候補に `fill` / `upload` があり、対応する `values` / `files` があるときだけ付与する。
- **トークン予算制御と一時失敗リトライ（`src/policies/jev-fit.ts`、`jev-client.ts`）**: `TOKEN_BUDGET = 24,000` トークン（および Jev 側の質問要素上限）を超える場合は、末尾の低優先度候補の削除と本文の短縮を行って収める。Jev がサイズ超過エラーを返した場合は予算を縮小して再計算する。判断呼び出し自体はブラウザへの変更を伴わないため、一時的な `TimeoutError` は 1 回だけ再試行する。
- **オンデマンド Vision（`src/agent/vision-fallback.ts`）**: `unseenCanvases > 0` かつ DOM 候補スコアが低い（`< 2.2`）場合、または `STUCK` 回復時にのみ、表示範囲の JPEG を 1 枚 Jev Vision（`locateBox`）へ送る（同一 URL あたり最大 2 回）。受け取った正規化座標の中心を `inspectPoint` で調べてから `Browser.act` に渡し、`read_only` 検査もそのまま適用する。

### Layer 3: Fast-Path・決定論スキャナ・Arbiter

- **Fast-Path（`src/agent/fast-path.ts`）**: Jev 呼び出し前に 0-Jev で以下を判定する。
  1. **明示停止条件**: ゴール内の `Stop when ... is shown` が 2 ステップ目以降で画面本文に一致したら即 `GOAL_REPORTED`。
  2. **サインイン障壁**: `facts.signInGate` が真で、開始 URL と違うページにいるときは、goal に無関係な別の用事があるかを Jev の `noul` に聞き（`asksSeparateJobs`、0.7 以上、1 試行に 1 回）、あれば開始 URL へ戻す。壁へ進んだ操作（種類とラベル）は、この試行では Arbiter が却下する（`walledSigs`）。以後の `goal_done` は「サインインが要る部分を除いて」聞き、完了の詳細にはサインインしなかったページを書く（`withSkipped`）。それ以外は即 `NEEDS_HUMAN` で返す。
  3. **新規タブ自動切替**: 直前よりタブ数が増え、`tab` 操作が存在する場合は自動で最新タブへ切り替える（`read_only` 確認付き）。
  4. **無効送信ボタン用スクロール**: `disabledSubmitWithScroll` かつ残りスクロール可能な単一領域がある場合、その `scroll_element` を実行する。
- **長いページの検索（`src/agent/find.ts`）**: 観測に入る画面外の操作には上限があるので、画面より下の操作対象（名前と周囲の文字で 1 件、最大 5,000 件。親要素の遡りは `<main>`・`<nav>`・`<table>` 等のランドマーク手前で止める）が 200 件を超えるときは、ゴールと共通する語で順位を付ける（少数の行にしかない語ほど重い）。1 位が 1 画面の中に決まれば、そこへスクロールする。共通する語がないときは全行、同点が離れているときは同点の行（最大 80 件）を、40 行ずつ最大 8 並列で Jev の `noul` に聞く。中規模ページ（31〜200 件・3 画面超）の語一致ジャンプは、ゴールが先頭／1番目（`first`・`top post`・`number 1` 等）を指すときはスキップする。確率が 0.5 未満か、近い確率（差 0.1 以内）の行が 1 画面より離れていれば移動しない。行うのはスクロールだけで、押すかどうかは通常の判断に任せる。同じ URL とゴールでは 1 試行に 1 回だけで、`find` イベントを記録する。
- **0-Jev 決定論スキャナ（`src/scans/auto-scan.ts`、`paginated-section.ts`、`src/agent/scans.ts`）**:
  - `auto-scan.ts`: 走査できる一覧のあるページで、`goal` だけを state にした Jev の `noul` に一度だけ聞く（`src/agent/goal-intent.ts` の `askedScan`、0.7 以上）。「いちばん安い項目を押して選ぶ」なら最安走査（価格以外の条件がある goal は 0.5 以上で除く）、「条件に合う項目をすべて挙げる」と「回答を送る」の両方なら収集走査、「すべて読む」なら `read_list`。変更を求めるゴール（`asksChange`）や 1 件のみの一覧では `read_list` で完了しない。`read_list` は開始前に 1 ページ表示件数セレクト（最大 100 件）があれば拡大し、45 秒の wall-clock 上限で打ち切る。走査そのものは Jev を呼ばずに `observe → refuse → fresh → act` 経路でスクロール・`Show more`・ページ送りを走査し、完了時は `verifyBeforeFinalize`（`done-gate.ts`）を通す。押すか送る走査は実行の前に `plan.scanned` へ記録し、同じ goal の続きの呼び出しでは走らせない（何も押さなかったと分かれば記録を消す。`restart` か別の URL の指定でも消す）。`read_only` 拒否があれば即 `READ_ONLY` で停止する。
  - `paginated-section.ts` / `aux-luna.ts`: レビュー一覧（`.review-item` と星評価 CSS `%` の数値化。閉じたレビュータブ内では `complete=true` にしない）または注文履歴（`.table-wrapper.orders-history`）をページ送りしながら全件収集し、注文履歴では複数ページ走査後に必ず 1 ページ目へ戻す。注文履歴の抽出テキストは破棄せず `state.scannedSectionData`・`tacticalHints`・最終結果の `extracted` に保持する。すべてのページ送り操作は `page.actions` から見つけたアクションを `observe → refuse → fresh → act` で実行する。レビューを読むだけのゴールでは走査完了時に `verifyBeforeFinalize` を通して完了する。
  - 読めた範囲（`src/scans/coverage.ts`、`pager-facts.ts`）: 走査と詳細の巡回は、理由つきの `Coverage` を返して URL と goal ごとに `plan.list_coverage` へ保存する。`complete` は終わりの根拠（次へが無効・消えた、番号の最後、読んだページに戻る、総数の一致、ページ送りの部品がなく一番下で増えない）があり、理由が1つもないときだけ真。押せる「次へ」が残っていれば根拠を採らない。反応しなかった「次へ」「Load more」は保存して押し直さない。時間切れはその印を付けない。
- **操作リスク階層と Policy Arbiter（`src/agent/action-risk.ts`、`arbiter.ts`）**: `decideWithArbiter` が Layer 2 の知覚と Layer 1 の `StepFacts` / `AgentState` を統合して最終判断（`done` / `act` / `vision_fallback` / `decline` / `needs_value` / `stuck`）を下す。
  - **完了ゲート**: `numericTarget.targetReached`、未送信検索なし、`needsReviewsTab`（レビューを読むゴールのときだけ）/ `needsAscendingToggle` 偽の前提が揃い、`goalDone >= 0.85`（`numericTarget` ありは `0.88`）なら `done`。
  - **3 段階のリスク階層と下限スコア**: 全候補を **Tier 0（閲覧・移動：下限 `1.0`）**・**Tier 1（ローカル入力：下限 `0.8`）**・**Tier 2（変更・確定操作：下限 `1.5`）** に分類し、各階層の下限を満たす候補の中から最上位を選ぶ（低確信の変更操作より安全な移動操作を優先する）。下限未満の候補しか残らない場合は、`activeDialog` または `hasBlocker >= 0.6` なら `decline`、それ以外は `stuck`。
  - **やわらかい外部リンク境界**: `allow_domains` やゴールで明示されていない外部ホストリンク（`ext`）と画像/PDF リンク（`media`）に `-2.0` を課し、同一サイト内のリンクを優先する。それでも未許可の外部リンクが選ばれた場合は、`needsExternalCheck` を立て、実行前に Jev の単発 `external_nav_check`（`>= 0.75`）を確認し、低ければ `ESCALATE` でホストへ返す（OAuth 等のリダイレクトは遮断しない）。
  - **Commit Gate（Tier 2）**: Tier 2 の変更操作が `1.5 <= score < 2.5`、または別の Tier 2 候補と僅差（差 `< 0.5`）のときは `needsCommitCheck` を立て、実行前に Jev の単発 `commit_check`（対象・極性・入力の整合、`>= 0.75`）を確認する。基準未満なら実行せず `ESCALATE` でホストへ返す。
  - **その他のスコア補正・抑止**: `doNotSubmit` 違反（`-8.0`）、破壊的リスク `dest >= 0.6`（`-5.0`）、`blur` リバート済み入力（`-6.0`）、同一画面での失敗回数（`-2.5 * failCount`）、既に入力/選択済みの値（`-4.0`）、未送信検索時の検索ボタン加点（`+2.5`）/ 結果リンク減点（`-3.0`）、`needsAscendingToggle` 時の昇順ボタン加点（`+2.5`）、数値目標未達時の確定ボタンは選ばない（`-100`）、同一 URL での非反復クリック重複減点（`-1.8`）。同じ画面から 2 回使って戻ってきた操作・同ページ再読み込みリンク（`cycles.ts`）・未依頼のアカウント/カート操作・番号違いの品名には `-8.0`。
  - **回数の指定**: goal に 2〜10 の数（数字か英語の数詞）があるときだけ、一度押した操作について「この数がこのボタンを押す回数か」を Jev の `noul` に聞く（`notePressCounts`、0.7 以上、ラベルごとに1試行1回）。その回数までは往復の抑止と重複クリックの減点をしない。回数は画面の変化に関係なく実際に押した数で数え、達したら却下する（`-8.0`）。Vision フォールバックがその操作を指した場合も押さない（`AgentState.barred`。壁へ進んだ操作も同じ）。回数は呼び出しをまたいで持ち越さない。回数のある操作は、指定と押した数を `computed_facts.askedPresses` で Jev に渡す（画面が前と同じに見える押下も数に入る）。Jev がその操作を選んだら、残りの回数は Jev を挟まずに続けて押す（`pressAsAsked`）。押下の間はコードが画面を見て、URL やタブが変わる、ダイアログが出る、新しい操作が現れる、同じ操作が1つに定まらないときは Jev に戻す。押下ごとの鮮度確認は通常どおりで、押し直しはしない。この実行で一度でも画面を変えた操作の押下は、変化なしと操作の繰り返しの停止条件に数えない。
  - **欠損値**: 最善候補が `fill` / `upload` で値が解決できない場合は `needs_value`（補助 LLM 有効時は先に `aux_value` を 1 回試行）を返す。

### 実行前ガード・統一完了ゲート・安全原則

- **鮮度確認と非リトライ**: `Browser.act` 実行直前に `fresh()` を確認する。変更操作の結果が曖昧な `MutationUncertain` ではリトライも再計画も行わず即 `UNCERTAIN` で停止する。
- **`read_only` モード（最優先）**: `src/agent/readonly.ts` がフォーム送信（非 GET）、アップロード、フォーム外の未知ボタン、未承認の視覚クリック（`click_box`）を Form-Readiness ピボットや実行より先に拒否する。`Next Page` / `Previous Page` や `aria-expanded` 付きフィルタ・列表示切替、`Reset Filter` 等の明示的な閲覧 UI コントロールは `actions.js` で安全な閲覧操作として区別する。Fast-Path や 0-Jev スキャナ内でも同じ検査を通す。
- **Form-Readiness Contract（`src/agent/value-guard.ts`）**: フォーム送信ボタン実行前に、同一領域内の「未消費の `plan.values` に対応する空欄」「ゴールが本文を引用している空の本文欄」「`required: true` の空欄」を検査する。未入力があれば送信を拒否し、ソフト警告で諦めるのではなく Layer 3 が直接その空欄への `FILL`（値解決→`aux_value`→不可なら `NEEDS_VALUE`）へピボットする。数値不一致時は確定クリックをハードブロックし、2 回拒否後に `ESCALATE` でホストへ返す。
- **統一完了ゲートと変更不変条件（`src/agent/done-gate.ts`）**: Arbiter の `done` に加え、`aux_replan("done")`・`aux_visual_read("answer")`・`auto_scan` の完了申告もすべて `verifyBeforeFinalize` を通し、`[person]` ゲート・残ステップ・最後のチェックポイントを検証する。goal の停止文言（`Stop when … is shown`、`fast-path.ts`）と一覧→詳細巡回の完了は `finishIfMet`（`checkpoint.ts`）を通し、最後のチェックポイントを判定してから終える。変更を求めるゴール（`asksChange(goal)`）で変更操作が 1 回も実行されていない状態（`state.mutationsExecuted === 0` で、同じ試行の前の呼び出しにも変更がない）では、`aux_replan` / `aux_visual_read` による完了を拒否（再試行または `ESCALATE`）する。

### 停止条件

ループは `src/agent/guards.ts` の `stopReason` と各層の結果によって必ず停止する。

| 条件 | 閾値 | 結果 |
| --- | --- | --- |
| 実行操作数 / Jev 判断回数 / 経過時間 | 1 試行 30 操作 / 60 判断 / 180 秒 | `budget` |
| 連続して画面が変わらない操作（`sinceAnswer(history, attempt).slice(-3)`） | 3 回（`recovery` 後、`answer` 後、続きの呼び出し、画面変化でリセット） | `stuck`（回復試み後）。続きの呼び出しでは、この試行で通信を送ったクリックを同じ URL で繰り返さない（`restart: true` で解除） |
| 上下スクロール往復 / 同一クリック・ホバー反復 | 6 手（3 往復 / 6 連続） | `stuck`（回復試み後） |
| 2 操作の交互往復（トグル開閉など） | 4 手（2 往復） | `stuck`（回復試み後） |
| 同一 `<select>` への低確信（`< 0.4`）の選び直し | 3 連続 | `stuck`（回復試み後） |
| フォーム進捗のない低確信操作（`< 0.5`）の連続ドリフト | 5 連続 | `stuck`（回復試み後） |
| 無変化 `hover` / `scroll` / `scroll_element` の連続 | 2 回 | `stuck`（回復試み後） |
| 不可視要素（canvas/frame）ありの状態で要素未提示が連続 | 2 回 | `stuck`（回復試み後） |
| Arbiter で各リスク階層の下限（Tier 0: `1.0` / Tier 1: `0.8` / Tier 2: `1.5`）以上の候補なし | 下限未満 | `decline`（解決不可なら `blocked`）または `stuck` |
| Commit Gate（`commit_check`）または外部リンク境界（`external_nav_check`）の保留 | `< 0.75` | `escalate` |
| `continue_work` のチェックポイントの連続失敗 / `stop` の不一致 | 2 回拒否後の 3 回目 / 即時 | `check_failed`（または `check_inconclusive`） |
| `MutationUncertain` | 発生時即座に停止。`restart: true` なしの継続は拒否 | `uncertain` |
| 試行回数上限（`restart: true`） | 3 試行超 | エラー（`blocked` での終了を案内） |
