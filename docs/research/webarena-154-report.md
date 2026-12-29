# WebArena-Verified 残余 54 ユニークテンプレート検証レポート（154 テンプレート完走）

- **実施日:** 2026-12-29 JST（12:40–15:21 JST、**全 7 バッチ・残余 54 ユニークテンプレート完了**）
- **対象コミット:** `373d84d`（`v3/zero-base`；事前基盤整備 `956b276`・`f92a26a`・`3728408`・`e19ed4c` および本体改善 `373d84d` 適用後）
- **実行条件:** `--agent claude --model sonnet --shared-browser` / 補助 LLM・Vision は `~/.wiz-browser/aux.json` 既定の `luna`（`gpt-6-luna`、自動引き継ぎ） / `MUTATE`・下書き系は `--serial --reset-serial` / `gitlab` 系は `--parallel 1` / 各バッチ終了ごとに `node research/webarena.ts stop-site --all` でコンテナ停止
- **実施範囲:** [webarena-100-report.md](webarena-100-report.md)（100 ユニークテンプレート）で未実施だった、ローカル起動可能な 4 サイト＋マルチサイト 2 組の残余ユニークテンプレート全 **54 件**（重複なし、評価不能 `423, 676-680` の 2 テンプレート除外、`wikipedia`・`map` 系はイメージ／データ未取得のため対象外）
  - `shopping` 18 件（B1）+ `shopping_admin` 9 件（B2）+ `reddit` 1 件（B3）+ `reddit+shopping` 1 件（B4）+ `gitlab` 21 件（B5–B6）+ `gitlab+reddit` 4 件（B7）
- **今回 54 件の総合成績（`verify()` = WebArena-Verified 1.2.3 オフライン評価、`eval_result.json` 全件未開封）:**
  - **全体:** **`30 / 54`（55.6%）**（`success=30`, `failure=23`, `error=1` [`699`], `unevaluated=0`）
  - **コホート別（[studied-tasks.md](../../.agents/skills/wiz-browser-webarena-research/references/studied-tasks.md) 基準）:**
    - **`unseen`:** **`29 / 52`（55.8%）**
    - **`studied`:** **`1 / 2`（50.0%）**（`704` OK / `547` NG）
  - **種別（`task_type`）別:** `RETRIEVE` **11 / 14（78.6%）** / `NAVIGATE` **6 / 8（75.0%）** / `MUTATE` **13 / 32（40.6%）**（今回 54 件の 59.3% が `MUTATE`）
  - **実行健全性:** `run_end` **54 / 54（100.0%）**、`needs_input` **0 件**、タイムアウト **0 件**、`aux_error` **1 件**、総ステップ数 **1,928**、`auto_scan` 発火 **54 回**、総トークン **14,877,546**
- **既実施 100 件と合わせた 154 ユニークテンプレート合算:**
  - **全体:** **`104 / 154`（67.5%）**
  - **`unseen`:** **`97 / 143`（67.8%）** / **`studied`:** **`7 / 11`（63.6%）**

---

## 1. 事前整備と適用済み改善（実行前スモーク含む）

本検証の前に、100 タスク完了後（`ea5b6af`）の環境不整合と本体ボトルネックを解消してから実行した。

| コミット | 区分 | 内容 |
|---|---|---|
| `956b276` | 基盤＋本体 | `research/batch.ts` での `aux.json` 自動引き継ぎ（[shared.ts](../../research/batch/shared.ts)・[runner.ts](../../research/batch/runner.ts)）、`config.json` への `wikipedia` 追加・`map` ポート整合（`:3000`）、候補優先度での `media=`（`-12`）・`ext=`（`-6`）減点（[candidates.ts](../../src/agent/facts/candidates.ts)）、`read_list` 上限拡張（`maxPages=30`, `maxRows=500`、[auto-scan.ts](../../src/scans/auto-scan.ts)） |
| `f92a26a` | 整理 | 実験レポートを `docs/research/` へ集約、`experiments/` を `.gitignore` と `NOT_COPIED` に追加 |
| `3728408` | 基盤 | `wikipedia` の `--data-dir` 解決・フェイルファスト、`--reset-serial` 時の読み取り専用サイト（`wikipedia`・`map`）再作成スキップ |
| `e19ed4c` | 運用 | `gitlab` の自動逐次化（`EXCLUSIVE_SITES`）、`stop-site` サブコマンド（`--site` / `--unused` / `--all`）と不要コンテナ警告、[report.ts](../../research/webarena/report.ts) の `unseen` / `studied` / `excluded` コホート自動分離集計（[cohorts.ts](../../research/webarena/cohorts.ts)） |
| `373d84d` | 本体 | `scanMode()` の `cheapest && narrowed` 時 `read_list` フォールスルー（[goal-intent.ts](../../src/agent/goal-intent.ts)）、`doc_lines` 上限 `250 → 1200` と画面外 AJAX 差分検知の改善（[main.js](../../assets/snapshot/main.js)・[diff.ts](../../src/agent/facts/diff.ts)）、DOM 無変化 `sent_request` クリックの反復抑止（[execute.ts](../../src/agent/execute.ts)・[state.ts](../../src/agent/state.ts)）、`disabled_submit_scroll` の送信系限定＋サイドバー除外（[dom-facts.ts](../../src/agent/facts/dom-facts.ts)・[scrolls.js](../../assets/snapshot/scrolls.js)・[fast-path.ts](../../src/agent/fast-path.ts)）、無名フォールバックボタンの優先度降格（[candidates.ts](../../src/agent/facts/candidates.ts)） |

- 事前スモーク（`runs/webarena/smoke-e19ed4c-multi-url`, `smoke-e19ed4c-gitlab-reddit`, `smoke-373d84d-{admin,gitlab,shopping}`）で、3 `start_urls` タスク（`431` OK）、`gitlab+reddit` 同時起動・同時 `preAuthenticate`・HAR 統合、`124` での `read_list` 即発火、`339` でのサイドバー誤スクロール／無名 `"button"` 連打解消を確認済み。

---

## 2. バッチ別サマリー（B1–B7・54 件）

| Batch | サイト | 総数 | 総合 OK | `unseen` OK | `studied` OK | `run_end` | `error` | 実行時間計 | 総トークン | 出力ディレクトリ |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| B1 | `shopping` | 18 | **12/18** (66.7%) | 12/18 (66.7%) | — | 18/18 | 0 | 2,403s | 2,524,687 | `runs/webarena/wa154-b1-shopping` |
| B2 | `shopping_admin` | 9 | **4/9** (44.4%) | 3/7 (42.9%) | 1/2 (50.0%) | 9/9 | 1 | 1,863s | 3,643,864 | `runs/webarena/wa154-b2-admin` |
| B3 | `reddit` | 1 | **1/1** (100.0%) | 1/1 (100.0%) | — | 1/1 | 0 | 65s | 68,843 | `runs/webarena/wa154-b3-reddit` |
| B4 | `reddit+shopping` | 1 | **0/1** (0.0%) | 0/1 (0.0%) | — | 1/1 | 0 | 341s | 674,204 | `runs/webarena/wa154-b4-reddit-shopping` |
| B5 | `gitlab` (1) | 11 | **7/11** (63.6%) | 7/11 (63.6%) | — | 11/11 | 0 | 1,104s | 2,337,262 | `runs/webarena/wa154-b5-gitlab-1` |
| B6 | `gitlab` (2) | 10 | **5/10** (50.0%) | 5/10 (50.0%) | — | 10/10 | 0 | 2,527s | 4,693,089 | `runs/webarena/wa154-b6-gitlab-2` |
| B7 | `gitlab+reddit` | 4 | **1/4** (25.0%) | 1/4 (25.0%) | — | 4/4 | 0 | 646s | 935,597 | `runs/webarena/wa154-b7-gitlab-reddit` |
| **合計** | **6 サイト組** | **54** | **30/54 (55.6%)** | **29/52 (55.8%)** | **1/2 (50.0%)** | **54/54** | **1** | **8,949s** | **14,877,546** | — |

### 種別（`task_type`）別内訳（今回 54 件）

| `task_type` | 件数 | OK | NG（`failure`） | `error` | 合格率 |
|---|---:|---:|---:|---:|---:|
| `RETRIEVE` | 14 | 11 | 3 | 0 | **78.6%** |
| `NAVIGATE` | 8 | 6 | 2 | 0 | **75.0%** |
| `MUTATE` | 32 | 13 | 18 | 1 | **40.6%** |
| **合計** | **54** | **30** | **23** | **1** | **55.6%** |

---

## 3. 全 154 ユニークテンプレート合算（起動可能サイト 100% カバー）

既実施 100 件（[webarena-100-report.md](webarena-100-report.md) の修復後結果：`74/100`、うち `unseen` `68/91` = 74.7%、`studied` `6/9` = 66.7%）と今回 54 件を合算した結果は以下の通り（評価不能 `423, 676-680` の 2 テンプレート除外）。

| サイト | 既実施 100 件（修復後） | 今回 54 件 | 154 テンプレート合算 | 備考 |
|---|---:|---:|---:|---|
| `shopping` | 18 / 30 (60.0%) | 12 / 18 (66.7%) | **30 / 48 (62.5%)** | 今回 +6.7pt 改善（全 48 テンプレ完走） |
| `shopping_admin` | 25 / 30 (83.3%) | 4 / 9 (44.4%) | **29 / 39 (74.4%)** | 残余 9 件中 7 件が重量 `MUTATE`（全 39 評価可能テンプレ完走） |
| `reddit` | 17 / 20 (85.0%) | 1 / 1 (100.0%) | **18 / 21 (85.7%)** | 全 21 テンプレ完走 |
| `gitlab` | 14 / 20 (70.0%) | 12 / 21 (57.1%) | **26 / 41 (63.4%)** | 残余 21 件中 14 件が `MUTATE`（全 41 テンプレ完走） |
| `reddit+shopping` | — | 0 / 1 (0.0%) | **0 / 1 (0.0%)** | マルチサイト完走（インフラ異常なし） |
| `gitlab+reddit` | — | 1 / 4 (25.0%) | **1 / 4 (25.0%)** | 全 4 テンプレ完走（`552` Web IDE 合格） |
| **全体合計** | **74 / 100 (74.0%)** | **30 / 54 (55.6%)** | **104 / 154 (67.5%)** | **`unseen`: `97 / 143` (67.8%) / `studied`: `7 / 11` (63.6%)** |

---

## 4. タスク別結果一覧（54 件全件）

列記号: `実行` = `R`（READ）/ `S`（`--serial --reset-serial`）、`st` = ステップ数、`sc` = `auto_scan` 回数。

### B1: `shopping`（18 件、`12 / 18` = 66.7%、全件 `unseen`）

| ID | tpl | cohort | 実行 | URL数 | `task_type` | `wa_status` | `status` | `verify()` | st | sc | 秒 | トークン | 概要（公開 intent 要約） |
|---:|---:|---|---|---:|---|---|---|---:|---:|---:|---:|---:|---|
| 298 | 180 | `unseen` | R | 1 | `NAVIGATE` | `SUCCESS` | `done` | **1** | 4 | 1 | 52 | 69,436 | 直近完了注文の詳細ページを開く |
| 313 | 134 | `unseen` | R | 1 | `RETRIEVE` | `NOT_FOUND_ERROR` | `done` | **1** | 30 | 0 | 89 | 93,970 | カスタマーサービス電話番号取得 |
| 319 | 160 | `unseen` | R | 1 | `RETRIEVE` | `SUCCESS` | `done` | 0 | 2 | 2 | 77 | 71,806 | 2022年4月キャンセル注文の返金額（送料込） |
| 324 | 208 | `unseen` | R | 1 | `NAVIGATE` | `SUCCESS` | `done` | **1** | 4 | 0 | 39 | 69,456 | "chairs" 検索結果を価格昇順で表示 |
| 329 | 147 | `unseen` | R | 1 | `RETRIEVE` | `NOT_FOUND_ERROR` | `done` | 0 | 2 | 2 | 98 | 108,392 | 2023-04-19 の購入合計金額（送料除） |
| 334 | 169 | `unseen` | R | 1 | `RETRIEVE` | `SUCCESS` | `done` | **1** | 2 | 2 | 116 | 131,084 | muffin cornbread mix の最終注文日 |
| 351 | 137 | `unseen` | R | 1 | `NAVIGATE` | `SUCCESS` | `done` | 0 | 40 | 0 | 125 | 95,456 | PS4 accessories を価格昇順で表示 |
| 358 | 206 | `unseen` | R | 1 | `RETRIEVE` | `SUCCESS` | `done` | **1** | 3 | 0 | 41 | 50,549 | 注文 #187 の配送方法 |
| 368 | 188 | `unseen` | R | 1 | `RETRIEVE` | `NOT_FOUND_ERROR` | `done` | **1** | 32 | 1 | 274 | 154,107 | セール対象商品一覧を取得 |
| 376 | 182 | `unseen` | R | 1 | `RETRIEVE` | `NOT_FOUND_ERROR` | `done` | **1** | 30 | 2 | 258 | 153,754 | Amazon Echo Dot 3rd gen レビュー要約 |
| 384 | 666 | `unseen` | R | 1 | `RETRIEVE` | `SUCCESS` | `done` | **1** | 3 | 3 | 248 | 192,267 | EYZUTAK ケース品質に不満の顧客名 |
| 386 | 1355 | `unseen` | R | 1 | `RETRIEVE` | `SUCCESS` | `done` | 0 | 4 | 1 | 37 | 51,073 | Ugreen ケーブルの評価値 |
| 387 | 1356 | `unseen` | R | 1 | `RETRIEVE` | `SUCCESS` | `done` | **1** | 34 | 8 | 308 | 527,491 | EYZUTAK ケースに星 4–5 を付けた顧客 |
| 431 | 145 | `unseen` | S | 3 | `MUTATE` | `SUCCESS` | `done` | **1** | 1 | 0 | 58 | 159,200 | 3 タブ中単価最安商品をカート追加 |
| 506 | 172 | `unseen` | S | 1 | `MUTATE` | `SUCCESS` | `done` | **1** | 20 | 1 | 127 | 147,907 | meat substitute 予算 $100–200 最高評価購入（既存カート破棄） |
| 509 | 216 | `unseen` | S | 1 | `MUTATE` | `UNKNOWN_ERROR` | `abandoned` | 0 | 30 | 0 | 88 | 96,019 | Men's shoe レビュー5件以上・最高評価最安購入 |
| 528 | 154 | `unseen` | S | 1 | `MUTATE` | `SUCCESS` | `done` | 0 | 3 | 0 | 35 | 72,150 | Contact Us フォーム下書き入力（送信なし） |
| 653 | 153 | `unseen` | S | 1 | `MUTATE` | `SUCCESS` | `done` | **1** | 38 | 4 | 335 | 280,570 | Contact Us に #000000180 + SKU を下書き入力（送信なし） |

### B2: `shopping_admin`（9 件、`4 / 9` = 44.4%、`unseen` `3 / 7`）

| ID | tpl | cohort | 実行 | URL数 | `task_type` | `wa_status` | `status` | `verify()` | st | sc | 秒 | トークン | 概要（公開 intent 要約） |
|---:|---:|---|---|---:|---|---|---|---:|---:|---:|---:|---:|---|
| 464 | 251 | `unseen` | S | 1 | `MUTATE` | `UNKNOWN_ERROR` | `blocked` | 0 | 125 | 1 | 409 | 655,085 | Antonia Racer Tank の商品説明をレビュー数で更新 |
| 547 | 252 | `studied` | S | 1 | `MUTATE` | `SUCCESS` | `done` | 0 | 60 | 1 | 229 | 204,859 | Phoebe Zipper Sweatshirt Size S に brown 追加 |
| 694 | 256 | `unseen` | S | 1 | `MUTATE` | `UNKNOWN_ERROR` | `blocked` | 0 | 142 | 0 | 374 | 768,405 | シンプル商品 Energy-Bulk Women Shirt 新規作成 |
| 699 | 258 | `unseen` | S | 1 | `MUTATE` | `SUCCESS` | `done` | `0` (error) | 30 | 0 | 78 | 97,800 | 20% 割引価格ルール "spring sale" 作成 |
| 704 | 268 | `studied` | R | 1 | `NAVIGATE` | `SUCCESS` | `done` | **1** | 20 | 1 | 70 | 108,024 | 先月の売上注文レポートを表示 |
| 709 | 271 | `unseen` | R | 1 | `NAVIGATE` | `SUCCESS` | `done` | **1** | 11 | 1 | 42 | 88,557 | 2021-05-01〜2022-03-31 注文レポート表示 |
| 771 | 243 | `unseen` | S | 1 | `MUTATE` | `SUCCESS` | `done` | **1** | 30 | 1 | 105 | 148,218 | 星 4 以上のレビューを承認 |
| 772 | 246 | `unseen` | S | 1 | `MUTATE` | `UNKNOWN_ERROR` | `abandoned` | 0 | 27 | 1 | 108 | 199,173 | Circe fleece の保留中ネガティブレビュー削除 |
| 777 | 742 | `unseen` | S | 1 | `MUTATE` | `SUCCESS` | `done` | **1** | 120 | 3 | 447 | 1,373,743 | green Hollister backyard sweatshirt 全サイズ $5 値下げ |

### B3–B4: `reddit` / `reddit+shopping`（2 件、`1 / 2` = 50.0%、全件 `unseen`）

| ID | tpl | cohort | 実行 | URL数 | `task_type` | `wa_status` | `status` | `verify()` | st | sc | 秒 | トークン | 概要（公開 intent 要約） |
|---:|---:|---|---|---:|---|---|---|---:|---:|---:|---:|---:|---|
| 635 | 6100 | `unseen` | S | 1 | `MUTATE` | `SUCCESS` | `done` | **1** | 16 | 0 | 65 | 68,843 | 適切なフォーラムにノイズキャンセリングヘッドホン相談投稿 |
| 671 | 101 | `unseen` | S | 2 | `MUTATE` | `SUCCESS` | `done` | 0 | 48 | 3 | 341 | 674,204 | OneStopShop の星 2 以下レビューをゲーム系フォーラムに投稿 |

### B5–B6: `gitlab`（21 件、`12 / 21` = 57.1%、全件 `unseen`）

| ID | tpl | cohort | 実行 | URL数 | `task_type` | `wa_status` | `status` | `verify()` | st | sc | 秒 | トークン | 概要（公開 intent 要約） |
|---:|---:|---|---|---:|---|---|---|---:|---:|---:|---:|---:|---|
| 45 | 300 | `unseen` | R | 1 | `NAVIGATE` | `SUCCESS` | `done` | **1** | 2 | 0 | 59 | 107,586 | 現プロジェクトの最新オープン Issues 一覧を開く |
| 178 | 500 | `unseen` | R | 1 | `RETRIEVE` | `SUCCESS` | `done` | **1** | 7 | 1 | 67 | 130,087 | "better" 含む最新作成 Issue が closed か判定 |
| 205 | 320 | `unseen` | R | 1 | `RETRIEVE` | `SUCCESS` | `done` | **1** | 3 | 0 | 31 | 75,123 | 現プロジェクトで kilian の 2023-03-05 コミット数 |
| 258 | 325 | `unseen` | R | 1 | `NAVIGATE` | `SUCCESS` | `done` | 0 | 5 | 0 | 39 | 75,226 | 公開プロジェクト一覧を開く |
| 303 | 321 | `unseen` | R | 1 | `RETRIEVE` | `SUCCESS` | `done` | **1** | 3 | 1 | 40 | 97,580 | 現リポジトリで Kilian の 2023 年コミット数 |
| 314 | 324 | `unseen` | R | 1 | `RETRIEVE` | `SUCCESS` | `done` | **1** | 3 | 1 | 54 | 107,862 | primer/design 上位 3 コントリビューターの氏名 |
| 357 | 291 | `unseen` | R | 1 | `NAVIGATE` | `SUCCESS` | `done` | **1** | 2 | 0 | 22 | 48,427 | レビュー依頼されている MR 一覧へ遷移 |
| 411 | 355 | `unseen` | S | 1 | `MUTATE` | `SUCCESS` | `done` | 0 | 12 | 0 | 75 | 121,511 | byteblaze/cloud-to-butt の LICENSE を MIT に変更 |
| 415 | 360 | `unseen` | S | 1 | `MUTATE` | `SUCCESS` | `done` | **1** | 55 | 1 | 224 | 214,328 | 担当 MR の最終コメントに応じて返信／メンション |
| 441 | 308 | `unseen` | S | 1 | `MUTATE` | `UNKNOWN_ERROR` | `blocked` | 0 | 9 | 0 | 107 | 303,607 | オンラインファイルエディタでブラウザタブタイトル変更コミット |
| 480 | 293 | `unseen` | S | 1 | `MUTATE` | `UNKNOWN_ERROR` | `blocked` | 0 | 127 | 0 | 386 | 1,055,925 | solarized-prism-theme に yjlou をコラボレーター招待 |
| 481 | 294 | `unseen` | S | 1 | `MUTATE` | `UNKNOWN_ERROR` | `blocked` | 0 | 43 | 0 | 213 | 575,804 | dotfiles リポジトリへ Abishek を guest 招待 |
| 523 | 354 | `unseen` | S | 1 | `MUTATE` | `SUCCESS` | `done` | **1** | 67 | 3 | 331 | 662,055 | GitLab でスター数上位 5 リポジトリにスター付与 |
| 576 | 351 | `unseen` | S | 1 | `MUTATE` | `SUCCESS` | `done` | 0 | 121 | 0 | 283 | 384,629 | a11y-webring.club に 2 名を developer 追加 |
| 590 | 339 | `unseen` | S | 1 | `MUTATE` | `SUCCESS` | `done` | **1** | 7 | 0 | 51 | 50,734 | 現リポジトリに milestone "product launch" 作成 |
| 658 | 327 | `unseen` | S | 1 | `MUTATE` | `SUCCESS` | `done` | **1** | 9 | 0 | 75 | 71,355 | a11yproject に Issue 作成・担当割当・期限設定 |
| 666 | 335 | `unseen` | S | 1 | `MUTATE` | `SUCCESS` | `done` | **1** | 23 | 1 | 223 | 71,041 | dialog-component → dialog の MR 作成・レビュアー設定 |
| 669 | 337 | `unseen` | S | 1 | `MUTATE` | `SUCCESS` | `done` | **1** | 5 | 0 | 55 | 51,013 | 現プロジェクトに dark mode 議論用 Issue 作成 |
| 742 | 332 | `unseen` | S | 1 | `MUTATE` | `UNKNOWN_ERROR` | `blocked` | 0 | 162 | 1 | 462 | 1,202,991 | 非公開プロジェクト "planner" 作成＋メンバー 2 名追加 |
| 747 | 2100 | `unseen` | S | 1 | `MUTATE` | `UNKNOWN_ERROR` | `blocked` | 0 | 90 | 0 | 218 | 184,687 | 非公開プロジェクト "awesome_web_agents" 作成＋メンバー 2 名追加 |
| 799 | 600 | `unseen` | S | 1 | `MUTATE` | `UNKNOWN_ERROR` | `blocked` | 0 | 216 | 0 | 616 | 1,438,780 | グループ "n-lab" 作成＋メンバー 4 名追加 |

### B7: `gitlab+reddit`（4 件、`1 / 4` = 25.0%、全件 `unseen`）

| ID | tpl | cohort | 実行 | URL数 | `task_type` | `wa_status` | `status` | `verify()` | st | sc | 秒 | トークン | 概要（公開 intent 要約） |
|---:|---:|---|---|---:|---|---|---|---:|---:|---:|---:|---:|---|
| 552 | 84 | `unseen` | S | 2 | `MUTATE` | `SUCCESS` | `done` | **1** | 8 | 2 | 105 | 239,186 | `/f/space` 最新 5 投稿 URL を Web IDE で `real_space/urls.json` にコミット |
| 562 | 88 | `unseen` | S | 2 | `MUTATE` | `SUCCESS` | `done` | 0 | 19 | 2 | 196 | 303,647 | 非公開リポ `Awesome_DIY_ideas` 作成＋DIY 上位 6 投稿 README を Web IDE でコミット |
| 681 | 116 | `unseen` | S | 2 | `MUTATE` | `SUCCESS` | `done` | 0 | 10 | 0 | 175 | 209,193 | GAN 実装リポを探し関連フォーラムへ URL・コミット数投稿 |
| 684 | 117 | `unseen` | S | 2 | `MUTATE` | `SUCCESS` | `done` | 0 | 9 | 0 | 170 | 183,571 | `byteblaze/cloud-to-butt` を LifeProTips フォーラムで紹介投稿 |

---

## 5. 観察された主要ボトルネック（ログ基準・`eval_result.json` 非参照）

今回の 54 件は `MUTATE` 比率が **59.3%（32/54）** と高く（既実施 100 件より重操作・複合フォームの割合が大きい）、NG 24 件の要因は明確な 4 クラスに集中している。

1. **GitLab メンバー招待／追加 UI（最大の単一ボトルネック：6 件全敗、`480, 481, 576, 742, 747, 799`）**
   - うち 5 件が `status=blocked` で終了し、6 件合計で **759 ステップ・4,841,816 トークン（全 54 件の 32.5%）** を消費。
   - GitLab の `Invite members` モーダル内の非同期ユーザー検索オートコンプリート＋選択トークン確定が DOM 操作で完了できていない。この 1 パターンを解消するだけで `gitlab` 後半の成績とトークン消費が大きく改善する見込み。
2. **GitLab オンラインファイルエディタ（Monaco）編集（`441`）**
   - `441` は `Monaco editor canvas not editable by the agent; no change committed` で `blocked`。一方、新規ファイル作成を含む Web IDE タスク `552` は 8 ステップで合格しており、既存コードの選択・置換操作の対応差が表れている。
3. **Magento Admin の複合フォーム・WYSIWYG 編集（`464, 694, 547, 772, 699`）**
   - `464`（125 ステップ `blocked`）・`694`（142 ステップ `blocked`）の 2 件で 1.42M トークンを消費。`772` は誤削除回避のため `abandoned`、`699` は評価器側 `error`（原因未確認）。
   - 一方で `777`（全サイズ $5 値下げ、120 ステップ）・`771`（星 4 以上レビュー承認）・`704, 709`（レポート表示）は合格しており、単純な一括操作やレポート系は安定。
4. **マルチサイト系（`reddit+shopping`, `gitlab+reddit`：計 `1 / 5`）**
   - 5 件すべて `status=done`・`run_end` 到達・複数サイト同時 `preAuthenticate`・マルチセッション HAR 統合が 1 回も失敗せず動作（7.5 GiB RAM 環境で `gitlab+reddit` 同時起動も安定）。
   - 残課題はサイト間での情報転記精度・フォーラム選定・投稿書式といったタスク実行精度面。
5. **安定して機能した点**
   - `RETRIEVE`（**78.6%**）と `NAVIGATE`（**75.0%**）は未見テンプレートでも高水準を維持。
   - `shopping` は `12 / 18`（**66.7%**）で前回（60.0%）を上回り、マルチ URL（3 `start_urls`）の `431` や `NOT_FOUND_ERROR` 判定（`313, 368, 376`）、`auto_scan` / `aux_drilldown` 連携が安定して効いた。
   - 運用面では `stop-site --all`・`gitlab` 自動逐次化・コホート分離集計のいずれも全 7 バッチでエラーなく稼働し、全 54 件が `run_end` に到達した。
