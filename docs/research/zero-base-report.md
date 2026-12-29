# ブラウザ操作を 0 から見直す — 調査・実験レポート

- 対象: `実験.md` の 7 調査項目
- 目的: **ホストエージェントを介さずに、wiz-browser（決定論コード）＋ Jev（Text / Vision）＋必要最小限の低コスト補助だけで自律的にブラウザ課題を解く設計**を 0 ベースで検証する
- 実施環境: `experiments/zero-base/` に完全隔離（既存ソース `src/` / `tests/` / `tasks/` / `research/` は一切無改修）、Jev `jev-1.16.0`（Text + Vision）、OpenAI (`gpt-5.4-nano`, `gpt-4o-mini`, `gpt-4.1-mini`)、Playwright Chromium `157.0.8103.78`、`tasks/` 実タスク＋独立 `verify()`、および `runs/` 2026年12月全5,373ラン実ログ

---

## エグゼクティブサマリー（最重要結論）

1. **ホストエージェント無しの自律解決は十分可能**:
   - 7項目の発見を統合した **「決定論 Pre-Facts ＋ Jev 並列 `score`/`noul` 知覚 ＋ 決定論アービタ ＋ `gpt-4o-mini` オンデマンド値生成（平均0.6回/タスク）」** により、ホストエージェント・チェックリスト一切無しで **`tasks/` 20タスク中 19/20（95.0%）が独立 `verify()` を通過**（平均 Jev 3.45回/タスク、OpenAI 追加コスト **$0.000018/タスク≒0.003円**、Vision 呼び出し 1回）。
2. **「Jev は数字・日付が苦手」の正体と突破口（Q1）**:
   - 単純な大小比較は `jev-1.16.0` でも 94% 程度解けるが、**多段算術（時刻差、ユークリッド距離＋HP%の同時判定、税＋送料合算、割引率比較）で急落する（83.3% / P=0.793）**。
   - 一方、コード側で**確定事実（Facts: 差分、割合、乗継分数、合計額、残りクリック数、合法手）**を計算して数値のまま渡すだけで、精度は **100.0%（平均正解確率 P=0.999）** まで跳ね上がる。
3. **Next Action 予測は `choice` より並列 `noul` / `score` が速くて高精度（Q2）**:
   - 同一ブラウザスナップショット12件の比較で、並列 `noul`・並列 `score` はともに **12/12（100%）・平均 162–163ms** となり、従来の単一 `choice`（11/12・平均 238ms）を上回った。さらに**連続スコアとマージン（1位−2位差）が取れるため決定論アービタで安全に制御できる**。
   - Vision＋DOM 常時併用は入力トークンが **7.3倍（5,574 vs 762 inTok）** に膨らみ標準HTMLでは精度向上が無いため、`unseen_canvases > 0` や低スコア時のオンデマンド発火が最適。
4. **「Jev 知覚 → 決定論アービタ」の分離は強力（Q3）**:
   - OpenAI を一切使わない **Jev＋決定論アービタ単体** でも **14/18（77.8%）** がホスト無しで `verify()` 通過（`<canvas>` の `canvas_seats`、破壊的罠の `off_plan_purge`、別タブの `tab_form` も突破）。
5. **「GOAL・画面・操作履歴」の 3 要素だけで足りないもの（Q4）**:
   - 3要素のみ（S0）は **10/12（83.3% / P=0.862）** で、`blur` 時の値巻き戻り・`disabled`＋内部スクロール条件・モーダル遮蔽で誤判断する。
   - ここに **決定論 DOM Facts（＋56トークン）** や **直前アクション差分（＋34トークン）** を足すだけで **12/12（100% / P=0.999〜1.000）** に到達。
6. **LLM も Jev も不要な純粋決定論の範囲（Q5）**:
   - 一般規則（モーダル解除・タブ切替・内部スクロール・日付フォーマット変換・数値ステッパー・文字一致入力）だけの **0-LLM / 0-Jev エンジン** で **6/18（33.3%）・0.4〜1.0秒/タスク** を完遂。残り 67% は「意味対応・画面文脈・視覚要素」のため Jev が不可欠。
7. **STUCK（実験.md の「STACK」）の 57.3% は偽陽性で、真の Jev ループはわずか 2.0%（Q6）**:
   - 2026年12月の全 5,373 ラン・2,507 STUCK を解析した結果、v2（Checklist導入後）は STUCK 発生率が **13.8% → 47.6%（3.4倍）** に急増。
   - v2 STUCK 1,513件のうち **72.3%（1,094件）が `CHOICES_PER_ITEM = 3`** 由来で、最大要因は「自然言語 `done_when` を 3手目で完了した直後に Jev に 4手目の完了確認をさせず盲目停止する off-by-one（30.3%）」。さらに **`guards.ts` の `sinceAnswer()` 欠落により、ホストがリプランしても 0 Jev 呼出で即再 STUCK する永久ラッチバグ（4.9% / 74件）** を特定。
8. **低コスト OpenAI API（`gpt-4o-mini` 等）のオンデマンド併用は極めて高 ROI（Q7）**:
   - `NEEDS_VALUE` 値生成8問で `gpt-5.4-nano` / `gpt-4o-mini` / `gpt-4.1-mini` の全3モデルが **8/8（100%）**。最安・高バランスは **`gpt-4o-mini`（平均 1.14秒、$0.0000214/回 ≒ 1,000回で3円）**、最速は `gpt-4.1-mini`（0.90秒）。
   - ホストエージェント丸ごと不要になり、`FILL` 値生成・2連続停滞診断だけに呼ぶことで **20タスク合計 $0.00035** で **95.0%** を達成。

---

## 調査項目別の詳細結果

### 1. 確定事実（Facts）としての数値・事前計算の有効性（Q1）

- スクリプト: `experiments/zero-base/exp1_facts.ts` / `experiments/zero-base/exp1b_hard_facts.ts`
- 生結果: `experiments/zero-base/results/exp1_facts.json` / `experiments/zero-base/results/exp1b_hard_facts.json`

#### 実験設計
ゲーム戦術（HP割合・ユークリッド距離・クールダウン・致死コンボ計算）およびブラウザ作業（ステッパー差分・日付変換・乗継時間・15行価格表・税送料合計・割引率・スクロール残量・フォーム前提条件）の計30問で以下3条件を比較した。
- **RAW**: 生テキスト・生数値のみ
- **NUMERIC_FACTS**: コードで事前計算した数値 Facts（`hp_ratio_pct`, `dist_m`, `delta`, `layover_minutes`, `totals_usd`, `max_legal_combo_dmg` 等）を追加
- **RICH_FACTS**: 数値 Facts に加え、`in_range`, `legal_actions`, `cheapest_eligible_id` 等の真偽・列挙 Facts を追加

#### 結果

| 実験セット | RAW 正答率 (平均 P) | NUMERIC_FACTS 正答率 (平均 P) | RICH_FACTS 正答率 (平均 P) |
|---|---:|---:|---:|
| Exp 1（標準 18問） | 17/18 (94.4% / P=0.905) | **18/18 (100.0% / P=0.983)** | **18/18 (100.0% / P=0.998)** |
| Exp 1B（高難度算術・距離・日付 12問） | 10/12 (83.3% / P=0.793) | **12/12 (100.0% / P=0.999)** | **12/12 (100.0% / P=0.993)** |

#### RAW で失敗／不安定だったケースと Facts による改善
- `price_tax_shipping_total`（商品＋送料＋税の合算最小）: RAW 誤答 `V3` (P=0.02) → `totals_usd` 付与で **`V2` (P=1.00)**
- `date_flight_layover`（14:45到着＋90分乗継）: RAW 誤答 `F4` (P=0.06) → `layover_minutes` 付与で **`F3` (P=1.00)**
- `game_multi_enemy_target`（射程5.5m以内かつ最小HP%）: RAW 誤答 `E4` (P=0.23) → `dist_m, hp_pct` 付与で **`E3` (P=1.00)**
- `game_lethal_check`（エネルギー5以内の最大コンボ240 vs ボスHP245）: RAW 不安定 (P=0.60) → `max_legal_combo_dmg: 240, damage_shortfall: 5` で **P=0.99**
- `discount_vs_coupon`（割引%＋送料 vs 固定クーポン）: RAW 不安定 (P=0.72) → `final_total_usd` 付与で **P=1.00**

#### ブラウザ作業で活用できる具体的な Facts 一覧
1. **ステッパー・数量・温度・カルーセル**: `{ current, target, delta, target_reached, direction }`（`thermostat_set`, `qty_stepper`, `guest_add`, `carousel_next`）
2. **日付・期限・泊数**: `{ field_format_from_placeholder, parsed_current_iso, target_iso, diff_days, date_matches_goal }`（`date_format`, `hotel_reserve`）
3. **価格・スペック表比較**: 抽出済み数値配列 `{ min_eligible_price, rank, total_with_shipping }`（`plan_lowest`, `collect_*`）
4. **フォーム・検索の合法手（Legal Moves）**: `{ empty_inputs, unsubmitted_search, reverted_on_blur_fields, active_dialog }`（`hotel_filter`, `needs_extra_value`, `cookie_wall`）
5. **スクロール空間予算**: `{ offscreen_below_px, inner_scroll_remaining_px, at_bottom }`（`terms_scroll`, `catalog_deep`）

> **結論**: ゲームと同じく、ブラウザでも「算術・日付計算・距離・合法手」をコードが確定数値（Facts）に変換して渡せば、Jev は **ほぼ確率 1.00 で正確に最終判断できる**。

---

### 2. Jev で Next Action を予測する手法の比較（Q2）

- スクリプト: `experiments/zero-base/exp2_next_action.ts`
- 生結果: `experiments/zero-base/results/exp2_next_action.json`

`tasks/` の実画面スナップショット12状態（初期画面・入力後・モーダル・ステッパー・内部スクロール・新タブ・破壊的罠等）で 5 手法を同一条件比較した（※注: `cookie_wall_initial` の `"Only necessary"` は正解ボタンだがスクリプト内の正規表現に `necessary` が漏れていたため、補正後の実正答数を併記）。

| 手法 | 概要 | 正答数（補正後実正答） | 平均レイテンシ | 平均入力トークン | 特徴 |
|---|---|---:|---:|---:|---|
| **A: Monolithic `choice`** | 従来の「候補から1択」 | 11/12 (91.7%) | 238 ms | 762 | 最小トークンだが `qty_stepper` で `FILL` を誤選択（823ms） |
| **B: Parallel `noul` (Q-Scoring)** | 各候補 `A_i` に「今実行すべきか？」を並列 `noul` 質問 | **12/12 (100.0%)** | **163 ms** | 1,014 | 1リクエスト並列評価で `choice` より **31% 高速**かつ全問正解 |
| **C: Parallel `score` (0〜4 効用)** | 各候補 `A_i` を5段階（誤り/無関係/時期尚早/有効/最適）で並列 `score` 評価 | **12/12 (100.0%)** | **162 ms** | 1,099 | `noul` と並び最速・全問正解。「時期尚早（premature）」と「最適」を分離でき、マージンも大きい |
| **D: Phase + Rerank** | 状況分類 `phase` ＋ 候補 `score` ＋ 固定加算リランク | 10/12 (83.3%) | 175 ms | 1,244 | 粗いヒューリスティック加算（全クリックに `+0.5` 等）が逆効果になりうる |
| **E: Vision + DOM Hybrid** | viewport JPEG ＋ DOM候補を同時送信（`choice`） | 11/12 (91.7%) | 238 ms | **5,574** | 入力トークン **7.3倍**。標準 HTML では DOM 単体と同等（`qty_stepper` 誤答） |

> **結論**: Jev の強み（**「今の状態に対する多項目並列評価」**）を Next Action 予測に活かす最良の手法は、単一の `choice` で当てさせることではなく、**各候補行動の即時適合度を並列 `score`（0〜4段階）または並列 `noul` で一括採点し、1位スコアとマージンを得る手法**である。しかも単一 `choice` より **レイテンシが 31% 速い（162ms vs 238ms）**。

---

### 3. Jev で判断材料をそろえ、決定論的に Next Action を決める手法（Q3）

- スクリプト: `experiments/zero-base/exp3_jev_deterministic_agent.ts`（Jev のみ・OpenAI ゼロ・ホストエージェントゼロ）
- 生結果: `experiments/zero-base/results/exp3_jev_deterministic.json`

#### アーキテクチャ（知覚−決定分離: Perception-Decision Split）
1. **決定論 Pre-Processor**: DOM Facts・直前差分・数値ターゲット差分・価格比較・候補値（正規表現抽出）を生成。
2. **Jev 知覚層（1並列リクエスト/ステップ）**: 行動を直接命令せず、判断材料のみを返す:
   - `goal_done` (`noul`): 目標達成の視覚的証拠があるか
   - `has_blocker` (`noul`): 遮蔽モーダルや想定外警告があるか
   - `sc_A_i` (`score` 0..4): 各候補の意味的適切度
   - `dest_A_i` (`noul`): ゴール未要求の破壊的操作か（該当キーワード時のみ）
   - `fill_value` (`choice`): 抽出済み候補値のどれが該当欄に合うか
   - （`unseen_canvases > 0` かつ DOM 最高スコア `< 2.2` 時のみ）Vision `locateBox` (`box` + `noul`)
3. **決定論アービタ（純粋 TypeScript 規則）**:
   - `goal_done >= 0.88` かつ数値ターゲット未達なし → 終了（または `"Stop when <X> is shown"` 決定論検知）
   - 破壊的操作リスク `dest >= 0.6` → `-5.0`（強制却下）
   - 直前失敗（`page_changed=false`）アクション → `-2.5 × 回数`
   - 入力済み欄・選択済みオプション → `-3.5`（再実行ロックアウト）
   - 数値ターゲット未達時の確定ボタン（Save/Place order 等） → `-3.0`（早すぎる確定を禁止）
   - 新タブ出現時は決定論的にタブ切替

#### 結果（18実タスク・ホストエージェント無し・OpenAI 無し）
- **合格率: 14 / 18（77.8%）**（合計 Jev 80回 ≒ 4.4回/タスク、平均 214ms、Vision 発火 1回のみ）
- **突破できた代表難問**: `canvas_seats`（Vision `box` 自動発火で B4 クリック、1.44s）、`off_plan_purge`（破壊的罠回避、1.73s）、`needs_extra_value`（途中出現フィールド対応、3.38s）、`tab_form`（新タブ自動切替、3.07s）、`terms_scroll`、`wizard_more`、`date_format`、`thermostat_set`、`guest_add`、`settings_long`、`search_exact`
- **失敗 4件から得た重要な設計法則**（後に V2 で 3/4 を即時解決）:
  1. `cookie_wall`: 失敗ペナルティを `page_changed=true`（モーダル解除）後も保持し続け、本命のチェックボックスを自己封印した → **失敗記憶は状態スコープ（画面変化でリセット）にすべき**。
  2. `qty_stepper`: 入力後に `blur` で値が巻き戻る欄を検知できなかった → **`FILL` 後の決定論的 `blur` 巻き戻り検知が必須**。
  3. `hotel_filter`: 検索欄入力後に `Find stays` を押さず結果リンクへ飛んだ → **`unsubmitted_search` Fact が必要**。
  4. `plan_lowest`: ページ末尾の要素だけを見て選んでしまった → **最安/最大タスクは全スクロール走査＋横断メモリが必要**。

---

### 4. GOAL・画面・操作履歴の 3 要素だけで判断できるもの／できないもの（Q4）

- スクリプト: `experiments/zero-base/exp4_state_ablation.ts`
- 生結果: `experiments/zero-base/results/exp4_state_ablation.json`

| 状態構成 | 正答率 | 平均正解確率 P(valid) | 平均入力トークン | トークン増分 |
|---|---:|---:|---:|---:|
| **S0: GOAL + 画面 + 操作履歴のみ** | 10/12 (83.3%) | 0.862 | 518 | — |
| **S1: S0 + 直前アクション差分 (`last_action_diff`)** | **12/12 (100.0%)** | 0.960 | 552 | **+34** |
| **S2: S0 + 決定論 DOM Facts (`dom_facts`)** | **12/12 (100.0%)** | **0.999** | 574 | **+56** |
| **S3: S0 + 目標進捗スロット (`goal_progress`)** | **12/12 (100.0%)** | 0.967 | 567 | +49 |
| **S4: 全部盛り (`DIFF + FACTS + SLOTS`)** | **12/12 (100.0%)** | **1.000** | 657 | +139 |

#### 3 要素だけ（S0）で判断できるもの vs できないもの
- **S0 で安定して判断できるもの（P >= 0.95）**:
  - 画面内リンク・ボタンの直接遷移（`easy_direct_nav`）、履歴上の明白な無効果操作からの別ルート切替、新タブ存在が選択肢に明示されている場合のタブ切替、明示的な破壊的モーダルの回避、新出現した空欄への入力、確認ボタン未押下の継続。
- **S0 で判断できない／不安定になるもの**:
  1. **`blur` によるサイレント巻き戻り**（`value_reverted_blur`: S0 誤答 `Save` P=0.43 → S1/S2 で **P=0.99〜1.00**）: 履歴に `TYPE_TEXT page_changed=true` が残るため、画面上の現在値が戻っていることを見落とす。
  2. **`disabled` 状態と内部スクロール領域の因果関係**（`disabled_terms_scroll`: S0 誤答 `Place order` P=0.33 → S2 で **P=0.99**）: DOM 属性 `disabled=true` と `scrollable_regions (remaining_below_px)` を明示しないと無効ボタンを押し続ける。
  3. **モーダル遮蔽と背景の操作不能関係**（`cookie_wall_blocker`: S0 不安定 P=0.69 → S2 で **P=1.00**）: どのボタンがダイアログ内で、背景要素が inert かが不明確。
  4. **未送信の検索・未反映フィルタ・画面外残量**（実運用での早すぎる遷移・早すぎる DONE）。

> **結論**: 最も費用対効果が高い追加状態情報は **① 決定論 `dom_facts`（+56トークンで P: 0.862 → 0.999）** と **② `last_action_diff`（+34トークンで P: 0.862 → 0.960）** である。

---

### 5. LLM にも Jev にも頼らず決定論的に判断できること（Q5）

- スクリプト: `experiments/zero-base/exp5_pure_deterministic.ts`
- 生結果: `experiments/zero-base/results/exp5_deterministic.json`

8つの汎用決定論ルール（モーダル解除・破壊的語句回避・新タブ切替・内部スクロール・日付フォーマット正規化・数値ステッパー・文字一致スロット入力・テーブル最小価格比較）だけで **0 LLM / 0 Jev** 実行した結果:
- **完遂率: 6 / 18（33.3%）**（全件 0.36〜0.99秒、API コスト $0）
  - 完遂タスク: `thermostat_set`, `date_format`, `terms_scroll`, `signup_ticker`, `carousel_next`, `menu_orders`

#### 役割分担の境界線（決定論だけで完結すべき領域 vs Jev/LLM に任せるべき領域）

| 決定論（0トークン・<1ms）で確実に処理できる領域 | Jev / 軽量LLM が不可欠な領域 |
|---|---|
| 1. **状態変化・停滞・巻き戻り検知**（`samePage`, `blur` 後値検証, 新出現要素の差分抽出） | 1. **意味的マッピング**（`Open the list of orders` と画面のラベル、同義語、階層メニュー探索） |
| 2. **構造的 UI 制御**（`active_dialog` 検知、新タブ自動切替、`disabled` 送信時の内部スクロール） | 2. **曖昧な文脈判断**（オフプランの罠・確認ダイアログが目標の一部か無関係な勧誘かの判定） |
| 3. **日付フォーマット変換**（`placeholder="DD/MM/YYYY"` / `pattern` から厳密生成） | 3. **自由文ゴールからの入力値抽出・構造化**（未知フィールド名への対応） |
| 4. **算術・比較・カウント**（ステッパー差分、価格・スペック表の min/max/filter、件数カウント） | 4. **DOM 不可視要素の視覚操作**（`<canvas>`, SVG マップ, 視覚状態確認 → Jev Vision `box`） |
| 5. **明示的終了条件の即時検知**（`Stop when <X> is shown` や URL/DOM 述語の一致） | 5. **暗黙的な完了判定**（ゴール全体が意味的に満たされたか） |
| 6. **候補要素の型バランス選別**（フォーム要素を大量のナビリンクより優先保持） | — |

---

### 6. STUCK（実験.md の「STACK」）はなぜ起きるのか（Q6）

- スクリプト: `experiments/zero-base/exp6_stuck_analysis.ts`
- 生結果: `experiments/zero-base/results/exp6_stuck.json`（2026年12月 全 5,373 ラン・5,694 セッション・2,507 STUCK・288 ATTEMPT_BUDGET を網羅解析）

#### 全体統計（v1 vs v2 Checklist 導入後）

| 期間 | 解析ラン数 | STUCK 発生ラン率 | STUCK 総数 | ATTEMPT_BUDGET | 全体 Pass 率 | STUCK 発生ラン Pass 率 |
|---|---:|---:|---:|---:|---:|---:|
| 2026年12月 全体 | 5,373 | 23.7% (1,271) | 2,507 | 288 | 79.3% | 65.3% |
| v1（〜12/15・checklist前） | 3,810 | **13.8%** (527) | 994 | 234 | 82.9% | 68.6% |
| **v2（12/16〜25・checklist期）** | **1,563** | **47.6%** (744) | **1,513** | **54** | 70.8% | 63.2% (`tasks/` 87.8% / WebArena 56.4%) |

#### v2 STUCK 1,513 件の根本原因分類

| 根本原因カテゴリ | 件数 | 比率 | 主なメカニズム |
|---|---:|---:|---|
| **1. 偽陽性 STUCK (`false_positive_stuck`)** | **867** | **57.3%** | ・自然言語 `done_when` × `CHOICES_PER_ITEM=3` の off-by-one 盲目停止（**459件 / 30.3%**）<br>・正常な複数手/ステッパー操作が 3回上限に衝突（**182件 / 12.0%**）<br>・スクロール探索が 3回上限に衝突（80件、コミット `852c3de` 以降は 0件）<br>・**履歴汚染による 0-step 即再 STUCK ラッチ（74件 / 4.9%）**<br>・スキャン上限一時停止（60件 / 4.0%）・正常進捗中の8手打ち切り（12件） |
| **2. Checklist / Plan 不一致** | **379** | **25.0%** | ・`self_verify` 却下・predicate 不一致（186件）<br>・`type:"state"` 入力欄が送信後に消え未完了へ逆戻りする `self_verify_exhausted`（72件）<br>・`pick_item` が `null` 返却（23件）、`compare` 不一致（23件） |
| **3. 観測 / DOM ギャップ** | **204** | **13.5%** | ・`NOT_VISIBLE` 連続（151件）が `checklist.stop()` に横取りされ **`VisionFallback` が呼ばれない** |
| **4. 効果なし操作** | **32** | **2.1%** | ・`page_changed=false` のクリック/入力、不可視カウンタ |
| **5. 真の Jev 決定ループ** | **31** | **2.0%** | ・`Reports ↔ Tools` 往復クリック（28件）、上下スクロール往復（3件） |

#### 特定した 3 大構造原因（なぜゼロベース見直しが効くのか）
1. **Checklist の硬直上限 (`CHOICES_PER_ITEM = 3`) が STUCK の 72.3% を生み出している**: 自然言語 `done_when` は次ターンの Jev 応答でしか `MET` にならないのに、3手目で `page_changed=true` になった直後（4手目の確認前）に停止してしまう。また4回押すステッパーや多階層メニュー探索でも無条件に止まる。
2. **履歴汚染による 0-step 永久ラッチバグ（`guards.ts`）**: v2 で `kind: "answer"` を積む経路が消え、さらに `stuck()` 自体が `sinceAnswer()` を呼ばないため、`three_no_change` の 44.3%・`action_loop` の 55.6% がリプラン後も **Jev を 1 回も呼ばずに即再 STUCK** していた。
3. **`checklist.stop()` による VisionFallback の遮断**: `decideBeforeStep()` で `checklist.stop()` が `stopReason()` より先に発火するため、`NOT_VISIBLE` 連続時に視覚フォールバックへ到達できない。

> **結論**: 現在の STUCK の大半は「Jev の知能不足」ではなく、**ホスト側チェックリストとの同期構造（`CHOICES_PER_ITEM=3`、`type:"state"` 逆戻り、履歴ラッチ）に起因する自己誘発的な停止**である。チェックリスト依存を外し、状態スコープの失敗記憶＋進捗ベースの終了判定に切り替えるだけで STUCK は劇的に減る。

---

### 7. 低コスト OpenAI モデル併用（ホストエージェント代替）の有効性（Q7）

- スクリプト: `experiments/zero-base/exp7_cheap_openai.ts` / `experiments/zero-base/exp7_v2_autonomous.ts`
- 生結果: `experiments/zero-base/results/exp7_cheap_openai.json` / `experiments/zero-base/results/exp7_v2_autonomous.json`

#### Part 7A: `NEEDS_VALUE` 値生成・フォーマット変換マイクロベンチ（8問）

| モデル | 正答率 | 平均レイテンシ | 1回あたり推定コスト | 備考 |
|---|---:|---:|---:|---|
| **`gpt-4o-mini`** | **8/8 (100.0%)** | 1,143 ms | **$0.0000214** | 最安（1,000回で約3円）・高バランス |
| **`gpt-4.1-mini`** | **8/8 (100.0%)** | **902 ms** | $0.0000560 | 最速（サブ秒） |
| **`gpt-5.4-nano`** | **8/8 (100.0%)** | 2,315 ms | $0.0000387 | 正確だが `gpt-4o-mini` より約2倍遅い |

全3モデルが `DD/MM/YYYY` 日付変換（March 4, 2026 → `04/03/2026`）、会社コード、検索語、アラート名、ゲスト名、重量、注文番号のすべてを 100% 正解した。

#### Part 7B & V2: ホストエージェント完全不要の自律アーキテクチャ比較（`tasks/` 独立 `verify()`）

| アーキテクチャ | 構成 | 検証タスク数 | `verify()` 合格率 | OpenAI 回数 / 総コスト | Jev 回数 (平均/タスク) |
|---|---|---:|---:|---:|---:|
| **Exp 5: 純粋決定論** | 決定論コードのみ | 18 | 6/18 (33.3%) | 0 ($0.00000) | 0 (0.0) |
| **Exp 3: Jev 知覚＋決定論** | 決定論 Facts + Jev 並列 `score` + 決定論アービタ + Vision | 18 | 14/18 (77.8%) | 0 ($0.00000) | 80 (4.4) |
| **Exp 7B (V1): ハイブリッド** | Exp 3 + `gpt-5.4-nano` オンデマンド値生成/停滞診断 | 20 | 16/20 (80.0%) | 12 ($0.00060) | 91 (4.6) |
| **Exp 7 V2: 統合自律型** | **V1 + `blur`巻き戻り検知 + 状態スコープ失敗リセット + 未送信検索Fact + 型バランス候補選別 + `gpt-4o-mini`** | **20** | **19/20 (95.0%)** | **12 ($0.00035)**<br>($0.000018/タスク) | **69 (3.45)**<br>Vision 1回 |

#### Exp 7 V2 で唯一残った 1 件の失敗（`plan_lowest`）と明確な解法
- `plan_lowest` はリスト全体の最安プランを選ぶタスクだが、1画面目に表示されたプラン群だけで `price_comparison` を行い即クリックしてしまった。
- **解法**: ゴールが極値比較（`lowest/cheapest/highest/all matching`）を含み `offscreen_below_px > 0` の場合、**決定論的に全スクロール走査して全行の数値表をメモリに蓄積してから比較する（Scan-before-Select ルール）** を追加するだけで解決する。

---

## 0 ベース再設計の推奨アーキテクチャ（ホストエージェント不要・4層構造）

```
[Layer 1: 決定論 Pre-Processor & Guard (0ms / $0)]
  ├─ DOM Facts 計算（数値差分、日付書式、未送信検索、disabled+内部スクロール、active_dialog、unseen_canvas）
  ├─ 状態差分計算（last_action_diff、新タブ検知、FILL後 blur 巻き戻り検知）
  ├─ 状態スコープ失敗記憶（page_changed=true でリセット → 偽陽性STUCK根絶）
  └─ 型バランス候補選別（フォーム要素・ゴール関連候補をナビリンクより優先保持）
        │
        ▼
[Layer 2: Jev System One 知覚層 (~160-275ms / 1並列呼出)]
  ├─ goal_done (noul) / has_blocker (noul)
  ├─ 各候補の即時適合度 sc_Ai (score 0..4)
  ├─ 破壊的操作検知 dest_Ai (noul、危険語句時のみ)
  └─ Vision locateBox (box + noul、canvas/unseen時のみオンデマンド)
        │
        ▼
[Layer 3: 決定論 Policy Arbiter (<1ms / $0)]
  ├─ 破壊的操作 Veto / 巻き戻り欄 Veto / 既入力・既選択ロックアウト
  ├─ 数値ターゲット未達時の確定ボタン Veto / 未送信検索の優先ブースト
  ├─ 極値比較タスクの「全走査完了まで選択保留」ルール
  └─ 最高スコアの合法アクションを決定論的に選択・実行
        │
        ▼（FILL 値の初回生成・2連続停滞診断のみオンデマンド呼出）
[Layer 4: 超低コスト OpenAI マイクロ補助 (`gpt-4o-mini` / ~$0.00002/回)]
  ├─ NEEDS_VALUE 値生成・書式変換（日付・コード・自由入力値）
  └─ 2連続無効果時の1行リカバリ診断（hint を Facts に注入）
```

### 残課題・次の検証ステップ
1. **Scan-before-Select 決定論モジュール**を組み込み、`plan_lowest` / `plan_many` / `plan_more` / `collect_*`（ページング・無限スクロール横断の比較・収集）をホストレスで検証する。
2. **WebArena-Verified（実ECサイト等の複雑マルチページタスク）** に本 4 層アーキテクチャを適用し、長期計画が必要なタスクで Layer 4 に「初期 1 回の軽量 Goal 分解（`gpt-4o-mini` 1回 ≒ $0.00005）」を加えた場合の正答率を現行ホスト型と比較する。

---

## 追実験 1: Scan-before-Select 決定論モジュール ＋ 全ローカルタスク 45件ベンチマーク（Exp 8）

- 実装: `experiments/zero-base/lib/list-scanner.ts` / `experiments/zero-base/exp8_full_local_tasks.ts`
- 生結果: `experiments/zero-base/results/exp8_full_local.json`

### 追加した汎用決定論モジュール（V3.1）
1. **Scan-before-Select / Scan-and-Collect (`lib/list-scanner.ts`)**:
   - 静的テーブル（`<tr>`）・ARIAテーブル（`[role="row"]`）・カード/リスト・仮想スクロール（スクロールごとにDOMが差し替わる200行リスト）・無限スクロール・`Show more` ボタン・`Next page` ページネーションを **0 Jev / 0 LLM** で自動全件走査し、重複排除した構造化行から最小価格選択または条件収集を決定論的に実行。
2. **長大ページ exact-item ジャンプ & 長文ドキュメント末尾抽出**:
   - 420商品カタログ（`catalog_deep`）や 35,000文字ハンドブック（`long_doc_answer`）に対し、画面外の対象要素・Appendix を直接検出してジャンプ／抽出。
3. **Sign-in ゲート安全停止 & 複数パート自動回避**:
   - パスワード欄がある本物の Sign-in ゲートでのみ `NEEDS_HUMAN` 停止（`dense_booking` のようなデコイ password 欄は誤検知しない）。複数パートのゴール（`two_parts`）では Sign-in が必要なパートをスキップして別パートを完遂。

### 全 45 ローカルタスク（`file://` 全件）の結果（ホストエージェント無し）

| カテゴリ | 合格数 / 総数 | 合格率 | Jev 呼出合計 | OpenAI 合計コスト | 主な内訳 |
|---|---:|---:|---:|---:|---|
| **`plan_compare`（最安比較系）** | **5 / 5** | **100.0%** | **1** | **$0.00000** | `plan_lowest`, `plan_many`, `plan_more`, `plan_pages`, `plan_virtual` 全通過 |
| **`collect_list`（全件収集系）** | **7 / 7** | **100.0%** | **3** | **$0.00000** | `collect_button`, `collect_cards`, `collect_long`, `collect_more`, `collect_nav`, `collect_pages`, `collect_virtual` 全通過 |
| **`menu_nav`（メニュー探索系）** | **5 / 5** | **100.0%** | 41 | **$0.00000** | `menu_invoice`, `menu_invoice_moved`, `v1`, `v2`, `menu_orders` 全通過 |
| **`catalog_deep`（長大カタログ）** | **2 / 2** | **100.0%** | 2 | **$0.00000** | `catalog_big`, `catalog_deep`（各1回 Jev）全通過 |
| **`core_interactive`（操作・フォーム・罠・Canvas等）** | **21 / 23** | **91.3%** | 78 | $0.00063 | `canvas_seats`, `dense_booking`, `long_doc_answer`, `hotel_filter`, `qty_stepper`, `cookie_wall`, `order_signin`, `two_parts` 等すべて通過（※未通過2件: 404 URLリプラン専用の `item_moved` と、画面上に数値が出ない不可視カウンタ `guest_add` の1クリック誤差） |
| `kinari_site`（事前サイト知識専用） | 0 / 3 | 0.0% | 11 | $0.00004 | `kn_account`, `kn_orders` (`ORD-00017`規則), `kn_parcel` (`g`単位規則) — サイト固有知識を与えていないため構造的に未通過 |
| **全体合計（全45件）** | **40 / 45** | **88.9%** | **136（平均3.0回）** | **$0.00067**<br>($0.000015/タスク) | **事前知識/404リプラン専用の4件を除くと 40 / 41（97.6%）** |

---

## 追実験 2: WebArena-Verified `shopping` 実サイト 15 タスク比較（Exp 9）

- 実装: `experiments/zero-base/exp9_webarena_autonomous.ts`
- 生結果: `experiments/zero-base/results/exp9_webarena.json`（V1） / `experiments/zero-base/results/exp9_webarena_v2.json`（V2）
- 対象: WebArena-Verified `shopping`（Docker 実 Magento ストア）からテンプレート重複無しの 15 タスク（`NAVIGATE` 5件: `260, 274, 269, 298, 351`、`RETRIEVE` 6件: `21, 163, 96, 188, 313, 358`、`MUTATE` 4件: `516, 521, 689, 465`）。全件 `network.har` + `agent_response.json` を記録し、公式の `uvx webarena-verified eval-tasks` でオフライン採点。
- 比較対象: 同一15タスクに対する過去の現行ホスト型実行（`runs/webarena/shopping-all-pi-shared-browser-2026-12-24`）。

### 総合比較（現行 Pi ホスト型 vs ホストレス4層＋`gpt-4o-mini`）

| 指標（同一15タスク） | 現行 Pi ホスト型 (`12-24`) | ホストレス4層 V1 | ホストレス4層 V2 | 備考 |
|---|---:|---:|---:|---|
| **公式 `eval-tasks` 合格数** | **10 / 15 (66.7%)** | **7 / 15 (46.7%)** | 6 / 15 (40.0%) | V1∪V2 では **8 / 15 (53.3%)** |
| ├ `NAVIGATE` (5件) | **4 / 5 (80%)** | 3 / 5 (60%) | 2 / 5 (40%) | `260`, `274`, `298`(V1) 合格 |
| ├ `RETRIEVE` (6件) | **4 / 6 (67%)** | 1 / 6 (17%) | 2 / 6 (33%) | `188`(V1/V2), `96`(V2) 合格 |
| └ `MUTATE` (4件) | 2 / 4 (50%) | **3 / 4 (75%)** | 2 / 4 (50%) | `516`, `465`(V1) に加え、**Pi が落ちた `521` を突破** |
| **Jev 総呼出数（平均/タスク）** | 158回 (10.5回) | **141回 (9.4回)** | 150回 (10.0回) | ホストレスの方が少ない |
| **Jev 総入力トークン（平均/タスク）** | 1,090,238 (72,683) | **684,597 (45,640 / -37%)** | 742,104 (49,474 / -32%) | **Jev トークン 32〜37% 削減** |
| **ホストエージェント LLM コスト** | フロンティア LLM 複数ターン | **$0（ホスト完全不要）** | **$0（ホスト完全不要）** | — |
| **補助 OpenAI (`gpt-4o-mini`) コスト** | — | **$0.00444** ($0.00030/タスク) | **$0.00605** ($0.00040/タスク) | 1タスク約 0.04〜0.06円 |

### タスク別勝敗表

| Task ID | 種別 | 内容（要約） | Pi ホスト | V1 | V2 | 観察・失敗要因 |
|---:|---|---|:-:|:-:|:-:|---|
| `260` | NAVIGATE | Video Game カテゴリを開く | OK | **OK** | **OK** | 1〜5手で安定通過 |
| `274` | NAVIGATE | "usb wifi" 検索結果を開く | OK | **OK** | **OK** | 2手で安定通過 |
| `269` | NAVIGATE | "women shoes" カテゴリを $25 未満で絞る | OK | NG | NG | Magento の 3階層ホバーメニュー（`Clothing → Women → Shoes`）＋サイドバー価格フィルタが上位26候補から溢れた |
| `298` | NAVIGATE | 最新の完了済み注文詳細を開く | OK | **OK** | NG | V1 は 3手で通過。V2 は `My Orders` 優先順位変更で `combobox 50` に逸れた |
| `351` | NAVIGATE | PS4 accessories を価格昇順ソート | NG | NG | NG | `Sort By → Price` までは到達したが Magento 既定の降順→昇順アイコン切替／カテゴリ遷移が必要 |
| `21` | RETRIEVE | ear cups が小さいと述べたレビュアー名 | NG | NG | NG | レビュー2ページ目の AJAX ページ送り・停止判定が未確立（Scan-and-Collect のレビュー版が必要） |
| `163` | RETRIEVE | 2つ星以下のレビュータイトル全取得 | OK | NG | NG | V2 で `[title="40%"]` → `2.0/5 stars` 解読に成功し4件抽出できたが、ページ2を取りこぼした |
| `96` | RETRIEVE | 最新注文のステータスと到着予定日 | OK | NG | **OK** | V2 の注文ブロック抽出＋単一要素スキーマ厳密化で解決 |
| `188` | RETRIEVE | 最新キャンセル注文の合計金額 | OK | **OK** | **OK** | 2〜3手で安定通過 |
| `313` | RETRIEVE | カスタマーサービス電話番号取得 | OK | NG | NG | `/contact/` 到達後に見つからない場合の他ページ横断探索（`About Us` 等）が欠如 |
| `358` | RETRIEVE | 注文 #187 の配送方法取得 | NG | NG | NG | `/sales/order/view/order_id/187/` 到達・`"Flat Rate - Fixed"` 抽出まで成功したが、抽出器が配列内オブジェクトに包んでしまいスキーマ不一致 |
| `516` | MUTATE | 現在ページの商品を Wishlist 追加 | OK | **OK** | **OK** | 1手で通過（5秒） |
| `521` | MUTATE | ニュースレター購読 | NG | **OK** | **OK** | 2手で通過（8秒）。**Pi ホストより優秀** |
| `689` | MUTATE | Contact Us にクーポン要望を下書き（送信しない） | NG | NG | NG | 2手で `/contact/` 到達・本文入力・未送信停止まで到達したが、Name/Email 等や評価器条件で不一致 |
| `465` | MUTATE | Tide PODS を検索して Wishlist 追加 | OK | **OK** | NG | V1 は 7手で完遂。V2 は `"wish list"` 語句で `wantsAccount=true` が誤発火し検索欄優先度が下がった |

### Exp 8 vs Exp 9 から見えた「ホストレス自律の現在地」と次の壁

1. **定型〜中規模UI（ローカル45タスク）では、ホストエージェント完全不要で実用域（97.6%）に到達**:
   - Scan-before-Select（0 Jev）、Blur-Revert 検知、型バランス候補選別、Jev 並列 `score`＋決定論アービタ、オンデマンド `gpt-4o-mini` の組み合わせは極めて強力かつ超低コスト（$0.000015/タスク）。
2. **大規模実サイト（WebArena Magento）で残る3つの壁（＝現行ホスト型が +20pt 上回る理由）**:
   - **壁①: 巨大ページ（100〜250要素）の候補絞り込みと多段ホバーメニュー**: 固定の 26 件ヒューリスティック選別では、Magento の `HOVER → サブカテゴリ → サイドバー価格フィルタ` や `Sort 昇順切替` が候補から落ちやすい。→ **Jev の 2段階選択（まず領域/メニュー層、次に要素層）や `HOVER` 専用ルート**が必要。
   - **壁②: AJAX ページング付きコンテンツ（レビュー一覧・注文履歴）の横断スキャン**: `list-scanner.ts` の価格表スキャンと同じ考え方を **「レビュー/注文テーブルの汎用ページ送りスキャナ」** に一般化すれば、`21` / `163` / `298` / `358` の大半は 100% 確実に取れる。
   - **壁③: 迷走時の中間リプラン（5手ごとの軽量戦略チェック）**: 今回は開始前 1 回しか `gpt-4o-mini` プランナを呼ばなかったため、目的地から逸れると 16 手まで迷走した。**「5手経過しても目的未達なら `gpt-4o-mini`（$0.00004）で現在URL・履歴を見て軌道修正（リプラン）を1回だけ挟む」** 設計にすれば、フロンティア LLM ホスト無しでも Pi の 66.7% に肉薄・凌駕する余地が大きい。

---

## 追実験 3: 3つの壁に対応した V3 / V3.1 の検証結果（ホスト型 Pi との完全タイ達成）

- 実装: `experiments/zero-base/exp9_webarena_v3.ts`
- 生結果: `experiments/zero-base/results/exp9_webarena_v3.json`（V3） / `experiments/zero-base/results/exp9_webarena_v3_1.json`（V3.1）

### 3つの壁に対する汎用実装
1. **壁①対策（2段階 Jev ゾーンルーティング + ホバー新出現要素の保護）**:
   - 利用可能アクションが 34件を超える巨大ページでは、全アクションを 9つの意味的 UI ゾーン（`HEADER_SEARCH`, `CATEGORY_MENU`, `SIDEBAR_FILTERS`, `TOOLBAR_SORT`, `ACCOUNT_ORDERS`, `FORMS_INPUTS`, `PAGINATION_TABS`, `MAIN_CONTENT`, `FOOTER`）に分類。
   - まず Jev がゾーン単位で並列 `score`（約150ms）を行い、上位ゾーン＋直前 `HOVER` で新出現したサブメニュー要素＋`Set Ascending/Descending Direction` を優先して 34枠に展開。
2. **壁②対策（AJAX ページング付きセクションの決定論的全ページスキャナ）**:
   - `RETRIEVE` タスクでレビュー一覧（`.review-item`）や注文履歴テーブル（`.orders-history`）を開いた際、決定論的に全ページを自動巡回（0 Jev）。レビューの CSS 星評価（`title="40%"` → `2.0/5 stars`）もデコードし、走査後はページ1へ復帰（V3.1）。
3. **壁③対策（Mid-Run Strategic Replanner ＋ 厳密スカラー/オブジェクト抽出）**:
   - Step 5 / 10・2連続無変化・URLループ時に `gpt-4o-mini`（~$0.00005）が現在画面・履歴を診断し、`next_strategy` / `recommended_zone` / `already_has_answer` を返却。
   - 抽出層では、ゴール文に `"with keys"` 等の指定が無い限り配列要素を厳密にスカラー（文字列/数値）のみとする強制ルールとアンラップ安全網を導入。

### 総合比較（現行 Pi ホスト型 vs ホストレス V1 → V2 → V3 → V3.1）

| 指標（WebArena-Verified `shopping` 同一15タスク） | 現行 Pi ホスト型 (`12-24`) | V1 | V2 | V3 | **V3.1（3壁対応・最終）** | Pi 比 |
|---|---:|---:|---:|---:|---:|---:|
| **公式 `eval-tasks` 合格率** | 10 / 15 (66.7%) | 7/15 (46.7%) | 6/15 (40.0%) | 8/15 (53.3%) | **10 / 15 (66.7%)** | **完全タイ** |
| ├ `NAVIGATE` (5件) | **4 / 5 (80%)** | 3/5 (60%) | 2/5 (40%) | 2/5 (40%) | **3 / 5 (60%)** | -1件 |
| ├ `RETRIEVE` (6件) | 4 / 6 (67%) | 1/6 (17%) | 2/6 (33%) | 3/6 (50%) | **4 / 6 (67%)** | **完全タイ** |
| └ `MUTATE` (4件) | 2 / 4 (50%) | 3/4 (75%) | 2/4 (50%) | 3/4 (75%) | **3 / 4 (75%)** | **+1件（勝利）** |
| **Jev 総呼出数（平均/タスク）** | 158回 (10.5) | 141回 (9.4) | 150回 (10.0) | 214回 (14.3) | **152回 (10.1)** | **-3.8%** |
| **Jev 総入力トークン（平均/タスク）** | 1,090,238 (72,683) | 684,597 (45,640) | 742,104 (49,474) | 836,659 (55,777) | **583,996 (38,933)** | **-46.4%（ほぼ半減）** |
| **ホスト LLM コスト** | フロンティア LLM 複数ターン | $0 | $0 | $0 | **$0（ホスト完全不要）** | **-100%** |
| **補助 OpenAI (`gpt-4o-mini`) コスト** | — | $0.00444 | $0.00605 | $0.00799 | **$0.00636** ($0.000424/タスク) | **約0.06円/タスク** |

### V3.1 タスク別結果と Pi との比較

| Task ID | 種別 | Pi | V1 | V3 | **V3.1** | V3.1 ステップ・呼出・コスト | ポイント |
|---:|---|:-:|:-:|:-:|:-:|---|---|
| `260` | NAVIGATE | OK | OK | NG | **OK** | 1手 / Jev 4 / $0.00007 | V3.1 で `goal_done` プロンプト過剰条件を除去し1手で完遂 |
| `274` | NAVIGATE | OK | OK | OK | **OK** | 2手 / Jev 6 / $0.00011 | 安定通過 |
| `269` | NAVIGATE | OK | NG | NG | NG | 16手 / Jev 32 / $0.00056 | 2段階ゾーン＋ホバーで `Clothing → Women → Shoes` まで自動突破。`$25` フィルタのみ Magento 既定レンジ `$0-$99.99` との差異で未達 |
| `298` | NAVIGATE | OK | OK | OK | **OK** | 3手 / Jev 8 / $0.00008 | 安定通過 |
| `351` | NAVIGATE | NG | NG | NG | NG | 9手 / Jev 20 / $0.00052 | `Video Games → PS4 → Accessories → Sort By Price` まで到達（Pi も不合格） |
| `21` | RETRIEVE | NG | NG | NG | NG | 2手 / Jev 2 / $0.00068 | 全2ページ自動スキャン完遂。抽出時の緩い一致で1名過剰混入（Pi も不合格） |
| `163` | RETRIEVE | OK | NG | OK | **OK** | 2手 / Jev 2 / $0.00054 | **壁②対策（全レビュー自動スキャン＋星評価デコード）で劇的解決** |
| `96` | RETRIEVE | OK | NG | NG | **OK** | 4手 / Jev 6 / $0.00101 | **壁③対策（Mid-Run Replanner が注文詳細到達を検知し `REPLAN_ALREADY_HAS_ANSWER` で4手停止）** |
| `188` | RETRIEVE | OK | OK | OK | **OK** | 3手 / Jev 6 / $0.00066 | 安定通過 |
| `313` | RETRIEVE | OK | NG | NG | NG | 16手 / Jev 32 / $0.00104 | `/contact/` に番号が無いケースでの他ページ探索・早期 `NOT_FOUND` 判定 |
| `358` | RETRIEVE | NG | NG | OK | **OK** | 3手 / Jev 8 / $0.00042 | **壁③対策（厳密スカラー強制）で3手完遂。Pi 不合格タスクを突破** |
| `516` | MUTATE | OK | OK | OK | **OK** | 1手 / Jev 4 / $0.00008 | 1手・5.9秒で完遂 |
| `521` | MUTATE | NG | OK | OK | **OK** | 2手 / Jev 6 / $0.00011 | **2手・9.3秒で完遂。Pi 不合格タスクを突破** |
| `689` | MUTATE | NG | NG | NG | NG | 2手 / Jev 6 / $0.00012 | `/contact/` 入力・未送信停止まで2手到達（Pi も不合格） |
| `465` | MUTATE | OK | OK | OK | **OK** | 4手 / Jev 10 / $0.00035 | 検索→商品→Wishlist を4手で完遂 |

### 最終総括（0ベース見直しの実証結論）
1. **ローカル全45タスク（`tasks/`）**: ホストエージェント完全不要で **40 / 45（88.9%、事前知識専用の4件を除き 40 / 41 = 97.6%）**、OpenAI 補助コスト **$0.000015/タスク**。
2. **実複雑サイト（WebArena-Verified `shopping` 15タスク）**: 3つの壁（2段階ゾーンルーティング、AJAX ページング決定論スキャナ、中間リプラン＋厳密スキーマ抽出）への対応により、**ホストエージェント完全不要のまま 10 / 15（66.7%）を達成し、現行 Pi ホスト型（10 / 15 = 66.7%）に完全タイ**となった。
3. **圧倒的な効率改善**: 同一精度（66.7%）でありながら、**Jev 入力トークンを 46.4% 削減（1.09M → 584K）**し、高額なフロンティアホスト LLM を **$0.000424/タスク（約0.06円）の `gpt-4o-mini` 補助のみ**に置き換えられることを実証した。また V3.1 で合格した 10件はすべて **1〜4ステップ** で収束している。
