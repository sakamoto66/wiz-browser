# v3 の実測検証（2026-12-26）

ブランチ `v3/zero-base`（`main` の 7f10651 からの未コミット変更）で、ホストを使わずエージェント（Jev と Layer 4 の `gpt-4o-mini`）だけを走らせた。成功判定は `verify()` と WebArena-Verified の judge だけ。各タスク1回で、ばらつきは測っていない。

## 静的検査とテスト

| 項目 | 結果 |
|---|---|
| `npm run check` | 通過 |
| `npm run build && npm run check:package` | 通過 |
| `npm run test:coverage` | statements・branches・functions・lines とも 70% 以上 |

各段階の条件は次のとおり。

- **A**: テスト画面の語に合わせた規則あり（移植直後の不具合を直した状態）。
- **B**: A に往復の抑止と、goal にないカート・ウィッシュリスト・比較・購読の操作の抑止を足した状態。
- **C**: B からテスト画面向けの規則を外した状態。
- **D（現在のコード）**: C で、往復の抑止を「同じ画面から同じ操作を2回」に緩め、goal の番号付き品名と番号違いの品を押さないようにした状態。

## ローカル `tasks/`

`node research/hostless.ts`（3並列）。目標は40件以上、かつ事前知識が必要な4件（`kn_account`・`kn_orders`・`kn_parcel`・`item_moved`）を除いて95%以上。

| 段階 | `ok` | 4件を除く |
|---|---|---|
| A | 41/46 | 41/42（97.6%） |
| B | 40/46（`qty_stepper` は Jev の接続失敗。単独の再実行は `ok`） | |
| C | 38/46 | 38/42（90.5%） |
| D | **37/46** | **37/42（88.1%）。目標に届かない** |

D の失敗は、事前知識の4件のほかに次の5件。

- `guest_add`: Add guest を2回しか押さない（試作でも失敗）。
- `thermostat_set`: 目標の温度に届く前に保存する。外した温度の規則が防いでいた。
- `catalog_deep`: 目的の品が候補に入らず、何も押さずに STUCK。外した「品名の位置へ先にスクロール」が補っていた。C では番号違いの商品を7件カートに入れ、D の抑止で止まるようになった。
- `menu_invoice_v2`・`menu_invoice_moved`: Jev が Billing より Reports を高く評価し、往復を抑止したあと STUCK。抑止がないと往復して30手の上限に達することがある。

## WebArena-Verified `shopping` 15件

`node research/hostless-webarena.ts` のあと `uvx webarena-verified eval-tasks`。各段階の前にコンテナを作り直した。目標は10件以上、Jev 入力 650K トークン以下。

| 段階 | 得点 | Jev 入力トークン |
|---|---|---|
| A | 8/15 | 1,184,659 |
| B | 7/15（298 は Jev の接続失敗。単独の再実行は成功） | 1,264,062 |
| C | 8/15 | 1,078,333 |
| D | **8/15** | **1,059,391** |
| 試作（`experiments/zero-base/exp9_webarena_v3.ts`） | 10/15 | 583,996 |

- D の失敗は 21・96・269・313・351・521・689。このうち 96・521 は試作では成功した。
- 269・351 は毎回違う画面を渡り歩いて30手の上限に達し、この2件で Jev 入力の約67%（707K）を使う。試作も2件は失敗したが、16手で打ち切っていた。
- A では依頼されていない「Add to Wish List」「Add to Compare」を押した。B 以降、押したのは依頼のある 516・465 だけ。
- STUCK は全段階で0。

## 解釈の注意

- D でも、汎用でない規則が残る。`auto-scan.ts` の行の読み取りは価格か容量（GB・TB）のある一覧に限り、`paginated-section.ts` のレビューと注文履歴の読み取りは Magento の構造に合わせている。WebArena の得点は、ほかのサイトでの成功率を示さない。
- 段階の差には Jev と `gpt-4o-mini` の実行ごとの揺れが含まれる。96 は、補助 LLM が「答えがある」と判定するかで結果が変わる。

## `experiments/zero-base/` の整理案

削除も移動もしていない。案は、`REPORT.md` と実験スクリプトを残し、`results/.tmp-chrome-*`（使い捨てプロファイル。壊れたシンボリックリンクで `biome` が警告する）と WebArena の HAR（Cookie を含む）を消すこと。
