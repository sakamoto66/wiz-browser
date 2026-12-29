# WebArena-Verified 100タスク連続検証・自動修復レポート

- **実施期間:** 2026-12-28 09:57–16:23 JST（**全 10 バッチ・100 ユニークテンプレート完了**）
- **コミット推移:** `16051fa` → `ad3f095` → `165df0a` → `a0ca8fa` → `022b852` → `d92856b` → `d43f4a1` → `9d06a23` (`v3/zero-base`)
- **実行条件:** `--agent claude --model sonnet --shared-browser` / `WIZ_BROWSER_AUX_LLM=1` / `WIZ_BROWSER_AUX_VISION=1` / MUTATE は `--serial --reset-serial`（`gitlab` は重量サイトのため `--parallel 1`）
- **実施範囲（全 100 タスク完了）:** `shopping` 30 タスク（B1–B3）+ `shopping_admin` 30 タスク（B4–B6）+ `reddit` 20 タスク（B7–B8）+ `gitlab` 20 タスク（B9–B10）＝ **計 100 ユニークテンプレート**（重複なし、既知評価不能 `423, 676-680` 除外）
- **総合成績（全 100 タスク）:**
  - **初回合計:** **71 / 100（71.0%）**
  - **自動修復＋再検証後合計:** **74 / 100（74.0%）**
    - `shopping`（B1–B3）: **18 / 30（60.0%）**（R2 `022b852`: 17/30 = 56.7%）
    - `shopping_admin`（B4–B6）: **25 / 30（83.3%）**（R2 `022b852`: 26/30 = 86.7%）
    - `reddit`（B7–B8）: **17 / 20（85.0%）**（B7 7/10、B8 8/10 → 修復後 **10/10 = 100.0%**）
    - `gitlab`（B9–B10）: **14 / 20（70.0%）**（B9 8/10、B10 6/10；不具合 0 件）
  - **自動修復した不具合:** **計 10 件（6 コミット）＋横断改善 2 コミット（`022b852`, `d92856b`）**（すべて単体テスト＋pre-commit 通過、B9–B10 完了時点で残存 wiz-browser／環境バグ 0 件）
- **運用方針:**
  - wiz-browser または検証環境の不具合 → 即座に自動修復・単体テスト追加・コミット・対象タスク再検証
  - それ以外の失敗（ホスト LLM の計画/判断ミス、Jev スコア誤差、評価器の厳密書式、サイト側の曖昧性）および改善案 → 本レポートに記録

## 進捗サマリー

| Batch | サイト | コミット | 対象タスク (10件) | 初回 OK/10 | 再検証後 OK/10 | 自動修復件数 | 出力ディレクトリ |
|---|---|---|---|---:|---:|---:|---|
| B1 | `shopping` | `16051fa` → `ad3f095` | 47,117,124,141,146,225,260,465*,516*,521* | 5/10 | 5/10 *(47/141 全件取得は修正確認)* | 2 | `runs/webarena/wa100-b1-shopping` / `wa100-b1-retest` |
| B2 | `shopping` | `ad3f095` | 21,96,118,158,163,188,231,436*,511*,585* | **8/10** | 8/10 | 0 | `runs/webarena/wa100-b2-shopping` |
| B3 | `shopping` | `ad3f095` → `165df0a` | 226,238,269,274,279,283,284,571*,689*,794* | 5/10 | 5/10 | 2 | `runs/webarena/wa100-b3-shopping` |
| B4 | `shopping_admin` | `165df0a` | 0,11,41,62,77,94,107,453*,458*,470* | **9/10** | 9/10 | 0 | `runs/webarena/wa100-b4-admin` |
| B5 | `shopping_admin` | `165df0a` → `a0ca8fa` | 112,119,127,128,157,183,193,486*,491*,496* | 7/10 | **8/10** *(157 OK)* | 2 | `runs/webarena/wa100-b5-admin` / `wa100-b5-retest157` |
| B6 | `shopping_admin` | `a0ca8fa` | 198,208,213,243,288,344,374,501*,538*,768* | **8/10** | 8/10 | 0 | `runs/webarena/wa100-b6-admin` |
| B7 | `reddit` | `d92856b` → `d43f4a1` | 27,399*,404*,409*,580*,595*,600*,610*,615*,714* | **7/10** | 7/10 *(595 ラベル・空転修正確認)* | 2 | `runs/webarena/wa100-b7-reddit` / `wa100-b7-retest595` |
| B8 | `reddit` | `d43f4a1` → `9d06a23` | 66,605*,620*,625*,630*,640*,645*,719*,725*,731* | **8/10** *(2 timeout)* | **10/10** *(625,731 OK)* | 2 | `runs/webarena/wa100-b8-reddit` / `wa100-b8-retest625-731` |
| B9 | `gitlab` | `9d06a23` | 44,102,132,168,259,293,389*,418*,448*,475* | **8/10** | 8/10 | 0 | `runs/webarena/wa100-b9-gitlab` |
| B10 | `gitlab` | `9d06a23` | 156,173,308,339,349,784,394*,446*,533*,661* | **6/10** | 6/10 | 0 | `runs/webarena/wa100-b10-gitlab` |
| **最終合計 (B1–B10)** | **4 サイト** | **`16051fa`..`9d06a23`** | **100 ユニークタスク** | **71/100 (71.0%)** | **74/100 (74.0%)** | **10 件** | — |

`*` は `--serial --reset-serial`（MUTATE）対象。

---

## 自動修復した不具合（wiz-browser / 検証環境）

1. **`ad3f095` — アカウントサマリー画面（直近 5 件プレビュー）での `drilldown` / `read_list` 誤発火（B1: `47`, `141`, `146`）**
   - **症状:** `/customer/account/` に表示される「Recent Orders（直近 5 件）」表に対し、`auto_drilldown` / `aux_drilldown` / `read_list` が `My Orders`（全 37 件）へ遷移する前に発火し、5 件だけで `GOAL_REPORTED` を返していた。
   - **修正:** [auto-drilldown.ts](../../src/agent/auto-drilldown.ts)・[aux-drilldown.ts](../../src/agent/aux-drilldown.ts)・[scans.ts](../../src/agent/scans.ts) に `isSummaryPreviewWithFullListLink()` ガードを追加（`My Orders` / `View All` リンクが存在するサマリー画面ではスキップ）。再検証で `47`・`141` とも `My Orders` へ遷移し全 37 件を取得できることを確認。
2. **`ad3f095` — ソート／ページ変更ごとの `aux_drilldown_plan` 重複発火（B1: `124`）**
   - **症状:** URL の `product_list_order` / `product_list_dir` 変化のたびに `aux_drilldown_plan` が 9 回連続発火し約 23 秒浪費していた。
   - **修正:** [auto-drilldown.ts](../../src/agent/auto-drilldown.ts) に `drilldownCheckKey()` を追加し、ソート・ページ系クエリを除外して重複判定＋1 attempt あたり最大 4 回に上限設定。
3. **`165df0a` — `aux-client.ts` の HTTP タイムアウト欠如による 5 分超ハング + レビュー重複キー強化（B3: `571`, B2: `21`）**
   - **症状:** タスク `571` で `aux_value` の OpenAI API リクエストが `latency_ms: 308,441`（5 分 8 秒）ハングした末に `fetch failed` となった。
   - **修正:** [aux-client.ts](../../src/agent/aux-client.ts) に 45 秒の per-call タイムアウト（`AbortSignal.timeout` + `AbortSignal.any`）を追加し、ハング時に即フォールバックできるようにした。併せて [paginated-section.ts](../../src/scans/paginated-section.ts) のレビュー重複キーに本文先頭 60 文字を追加。
4. **`a0ca8fa` — `ATTEMPT_BUDGET` の `restart: true` 案内追加 + 純粋閲覧ページでの `aux_drilldown` 過剰発火抑止（B4: `62`, B5: `157`, `491`）**
   - **症状:** `ATTEMPT_BUDGET` 後にホストが `restart: true` なしで 4〜8 回空転するケースが多発（`124, 226, 284, 62, 491`）。またタスク `157`（「View the details of all customers」）で `/admin/customer/index/` 到達後に `aux_drilldown` が 20 件の個別ページを巡回した。
   - **修正:** [guards.ts](../../src/agent/guards.ts) の `ATTEMPT_BUDGET` 文言に `pass restart: true to start a new attempt` を追記し、[aux-drilldown.ts](../../src/agent/aux-drilldown.ts) に純粋な一覧表示/遷移ページでは `should_drilldown=false` とするルールを追加。
5. **`d43f4a1` — `<button type="submit" value="...">` のラベル化け修正 + 操作要素 0 件ページでの `aux_visual_read` 空転防止（B7: `404`, `595`, `600`, `714`）**
   - **症状 (a):** [assets/snapshot/elements.js](../../assets/snapshot/elements.js) の `accessibleName()` が `element.tagName === "INPUT"` を確認せず `C.BUTTON_INPUT_TYPES.includes(element.type) && element.value` を返していたため、Postmill の `<button type="submit" value="1" title="Upvote">` 等が `"Upvote"` / `"Downvote"` ではなく `"1"` / `"-1"` と観測されていた（`404` 54 ステップ、`714` 75 ステップ、`595` で投票ボタン誤クリック連発）。
   - **症状 (b):** [src/agent/aux-visual.ts](../../src/agent/aux-visual.ts) で単体画像（`.jpg`）や 403 エラーなど操作要素 0 件のページで `aux_visual_read`（`trigger: "stuck"`）が `"continue"` ヒントを返すと、DOM 再試行を 3 回空転した末にヒントを破棄していた（`595`, `600`）。
   - **修正:** (a) `element.tagName === "INPUT"` ガードを追加（[tests/accessible-name.test.ts](../../tests/accessible-name.test.ts) に単体テスト追加）。(b) 操作可能アクション 0 件のページで `"continue"` ヒント時は即 `STUCK`（ヒント保持）で返し、`stuckHintCount(run) >= 2` 時は 3 回目の Vision API 呼び出し自体を省くよう修正（[tests/auto-drilldown-visual.test.ts](../../tests/auto-drilldown-visual.test.ts) に単体テスト追加）。`595` 再検証（`wa100-b7-retest595`）で `'Upvote'` / `'Retract upvote'` ラベル化と 403 ページでの即 `STUCK`（ヒント保持）を確認。
6. **`9d06a23` — `stopHar()` / `Browser.close()` の無制限ハング修正 + 既存セッション更新時の `allow_domains` 反映（B8: `625`, `731`）**
   - **症状 (a):** 外部広告系ニュースサイト（`psypost.org`・`sheknows.com`）を多数巡回したあとの `browser_session(action="close")` で [src/browser/har.ts](../../src/browser/har.ts) の `context.tracing.stopHar()` にタイムアウトがなく 17 分超ハングし、`run_end`・HAR 未出力のまま `acpx` 20 分タイムアウト（`exit=3`, `incomplete`）になっていた（`625`, `731`）。
   - **症状 (b):** タスク `731` の `restart: true` でホストが `allow_domains: ["localhost"]` を渡したのに、[src/service/do-session.ts](../../src/service/do-session.ts) の `applySessionUpdates()` が `input.allow_domains` を無視しており、そのまま外部サイト（`sheknows.com`）へ逸脱していた。
   - **修正:** (a) `stopHar()` に 20 秒タイムアウト（タイムアウト時は `.part` 削除＋エラー返却）を追加し、`Browser.close()`（[src/browser/index.ts](../../src/browser/index.ts)）の `context.close()` / `browser.close()` / CDP `detach()` にも `settleWithin()` 上限（10s / 3s）を設定。(b) `applySessionUpdates()` で既存セッションへの `allow_domains` を検証・マージし、[src/service/session-drivers.ts](../../src/service/session-drivers.ts) の `attachDriver()` で既存永続ドライバ再利用時にも `guardDocuments()` を適用（[tests/shutdown-har.test.ts](../../tests/shutdown-har.test.ts) に単体テスト追加）。`625`・`731` 再検証（`wa100-b8-retest625-731`）で **2/2（100%）合格**・所要計 5 分 50 秒（ハング完全解消）を確認。

---

## バッチ別詳細・非バグ要因・改善案

### Batch 1 (`shopping`, 10 タスク) — 5/10 OK (`117, 225, 260, 465, 516`)
- **タスク `47`（NG・仕様/ホスト判断）:** `ad3f095` で全 37 注文の表抽出自体は完璧（3 actions）になったが、課題文の `"over the past months"` の期間解釈でホストが全 25 件（2022–2023）を集計したため不一致。
- **タスク `141`（NG・ホスト集計）:** `ad3f095` で全 37 注文を取得後、March 2023 の food 関連注文の金額集計（`$24.42`）が評価期待値と不一致（品目判定または送料控除の解釈差）。
- **タスク `124`（NG・検索ノイズ＋予算超過）:** `"wireless earphone"` の検索結果に無関係商品（プロジェクタ・TV・$0.01 商品）が大量混入。改善案: `read_list` が Magento 検索グリッド（`.products.list.items`）も認識し価格帯を集約できるようにすれば、30 ステップ迷走を防げる。
- **タスク `146`（NG・単位/書式または商品詳細）:** `My Orders` から Sep 2022 の額縁注文を特定し `{width: 16, height: 24}` を返答（単位文字の有無または別サイズの可能性）。
- **タスク `521`（NG・ホスト側メールアドレス誤用）:** サインイン済みアカウント（Emma Lopez）のメールや My Account > Newsletter Subscriptions を使わず、ホスト自身のアカウントメールをフッター入力欄に入れてしまった。改善案: ホスト向け説明に「アカウントに紐づく操作はログイン中アカウント設定を優先する」旨を促すか、ニュースレター購読ページへの導線を意識させる。

### Batch 2 (`shopping`, 10 タスク) — 8/10 OK (`96, 118, 158, 163, 188, 231, 511, 585`)
- **wiz-browser / 検証環境エラー:** 0 件（全 10 件 `run_end` 到達、ホスト総トークン 820K）。`ad3f095` の `My Orders` サマリー回避が `96, 188, 231, 436` の全件で正常機能。
- **タスク `21`（NG・判定基準の解釈差 + 軽微改善案）:** `aux_extract` が `"Catso"`（"very small ears"）と `"Dibbins"`（"ear cups"）の両方を抽出したため評価基準と不一致。また `12 Reviews` タブに対し `rows: 11` だった点について、`src/scans/paginated-section.ts` の重複排除キー（`title|author|date`）に本文先頭を含める改善余地あり。
- **タスク `436`（NG・タスク仕様/チェックアウト完了済み）:** wiz-browser は `order_id/156` の `Reorder` → `Proceed to Checkout` → `Next` → `Place Order` まで完走し `Order #000000190` を確定（HAR にも全 `POST 200` 記録済み）。タスク側の期待状態（カート追加止めか別条件か）との不一致とみられる。なお注文完了画面で `aux_visual_read` が `stop` を返した点（`page_extract` で成功メッセージ取得済み）は軽微改善対象。

### Batch 3 (`shopping`, 10 タスク) — 5/10 OK (`238, 269, 274, 283, 794`)
- **タスク `226`（NG・ホスト判断）:** ホスト自身が「サブウーファー同梱バンドルを除けば上限 $375.19」と把握しつつ `$508.37` を選択した判断ミス。
- **タスク `279`（NG・検索結果網羅不足）:** 検索結果での 30 ステップ迷走後、Sony Bluetooth ヘッドホン一覧の抽出漏れ／ノイズ混入。改善案: `read_list` の Magento 商品グリッド対応。
- **タスク `284`（NG・検索迷走）:** 12 足以上収納可能な最安シューズラック探索で 30 ステップ予算超過後、別商品（$25.99 の 8-tier）を選択。
- **タスク `571`（NG・`aux_value` 308 秒ハング＋Line 2 住所入力漏れ）:** `aux_value` がタイムアウト（`165df0a` で修正済み）。また `Street Address: Line 2`（`Suite 100`）の入力が抜けた状態で保存された。
- **タスク `689`（NG・未送信フォーム検証 + `text:` チェック仕様）:** 「送信せず準備のみ」タスクで、ホストが `<textarea>` の入力値に対して `text:` チェックを指定し `INCONCLUSIVE` になった上、セッションを閉じて終了した。改善案: `checks` の説明でフォーム入力値の確認には `text:` が不向きであることを明記する。

### Batch 4 (`shopping_admin`, 10 タスク) — 9/10 OK (`0, 11, 41, 77, 94, 107, 453, 458, 470`)
- **wiz-browser / 検証環境エラー:** 0 件（全 10 件 `run_end` 到達、MUTATE 3/3 = 100%、RETRIEVE 6/7 = 85.7%）。`ui_bookmark` 自動リセットおよび `--reset-serial` がすべて正常動作。
- **タスク `62`（NG・フィルタ未適用＋`ATTEMPT_BUDGET` 後の `restart` 未指定）:** `Status = Complete` のみで絞り込まず全ステータスで件数集計したため顧客を誤選択。また `ATTEMPT_BUDGET` 到達後にホストが `restart: true` なしで 8 回連続呼び出しを行った（Batch 1 の `124`、Batch 3 の `284` でも同様）。改善案: `ATTEMPT_BUDGET` の `needs.why` に「新しい attempt で続行するには `restart: true` が必要」と明記する。また `READ_ONLY` のボタン判定で Magento Admin のフォーム外 `Search` ボタンが拒否された点も、`allow_controls` 誘導を分かりやすくする余地あり。

### Batch 5 (`shopping_admin`, 10 タスク) — 7/10 OK (`112, 119, 127, 128, 183, 193, 496`)
- **wiz-browser / 検証環境エラー:** 0 件（全 10 件 `run_end` 到達、RETRIEVE 6/7 = 85.7%）。
- **タスク `157`（初回 NG → `a0ca8fa` 再検証で OK）:** `Customers > All Customers` 到達後に `aux_drilldown` が 20 顧客の編集ページを巡回してしまっていたが、`a0ca8fa` の修正により再検証（`wa100-b5-retest157`）で 1/1 合格を確認。
- **タスク `486`（NG・Jev 操作脱線）:** `Page Title` 入力後に Jev が `Store View` の `All Store Views` を誤って解除してから `Save` を押したためページ設定が壊れた。
- **タスク `491`（NG・AJAX コメント送信後の画面変化検知漏れ）:** HAR 上では初回 Step 12 で `POST 200 /admin/sales/order/addComment/order_id/299/?isAjax=true` が正常送信されていたが、直後の `page_changed` が `false`（AJAX 完了待ち／`TEXT_LIMIT` 外）となり、Jev が未送信と誤認して 3 回重複送信した末にホストが `UNKNOWN_ERROR` を返答。改善案: クリック後の AJAX 完了待機（in-flight XHR settle）または `Comments History` 領域の直近変更検知を強化する。

### Batch 6 (`shopping_admin`, 10 タスク) — 8/10 OK (`198, 208, 213, 243, 288, 344, 374, 768`)
- **wiz-browser / 検証環境エラー:** 0 件（全 10 件 `run_end` 到達、RETRIEVE **6/6 = 100%**、NAVIGATE **1/1 = 100%**、MUTATE 1/3）。`a0ca8fa` の `ATTEMPT_BUDGET` 案内により、`288` 等で `restart: true` への移行がスムーズになった。
- **タスク `501`（NG・複数バリアント一括更新の複雑操作迷走）:** `Taurus Elements Shell` 親商品（350）と子バリアント（335）を一部保存したあと、グリッドの `Columns` / `Options` スクロールや国選択ドロップダウン（`notice-L3DNVF5`）に脱線して 3 attempts を消費しホストが `UNKNOWN_ERROR` で中断。
- **タスク `538`（NG・ラベルなし `street[1]` 欄の誤入力＋Billing/Shipping 選択ミス）:** Magento Admin の注文住所編集フォームで 2 行目住所欄のラベルが汎用 `"textbox"` になっており、1 行目・2 行目の両方に `"456 Oak Avenue"` を入力。さらに再セッションで Shipping Address（`address_id/597`）のみ修正し、期待対象である Billing Address（`address_id/598`）は未修正のまま終了した（なお `538` は `studied-tasks.md` に既掲載のタスク）。

### Batch 7 (`reddit`, 10 タスク) — 7/10 OK (`27, 399, 404, 580, 610, 615, 714`)
- **wiz-browser / 検証環境エラー:** `errs=0`、全 10 件 `run_end` 到達（RETRIEVE **1/1 = 100%**、MUTATE **6/9 = 66.7%**、ホスト総トークン 1.66M、`d92856b` の `displayHarFile()` で `404, 615, 714` のマルチセッション統合 HAR 表示も正常動作）。ただし `<button type="submit" value="...">` ラベル化けと 0 要素ページでの `aux_visual_read` 3 連続空転を発見し **`d43f4a1`** で自動修復済み。
- **タスク `409`（NG・対象コメント誤認＋外部リンク踏破）:** ホストが課題文の「the manager of the website in this post」（記事対象の `bookshop.org` 担当者コメント）をフォーラムのモデレータと解釈して別コメント（`1236043`）へ返信した後、モデレーションログ経由で外部リンク投稿をクリックし `chrome-error://chromewebdata/` で `blocked`。
- **タスク `595`（NG・外部リンク投稿クリック＋サイドバー `Subscribe` 到達難）:** Postmill では投稿タイトルリンクが外部記事（`astronomy.com` 403）や単体画像（`.jpg`）へ飛び、スレッド本体は `N comments` リンクから開く仕様。初回は投票ボタン誤クリック連発や別投稿からの購読で失敗。`d43f4a1` 再検証（`wa100-b7-retest595`）ではラベル修正・403 即停止が機能し 1 位スレッド（`/f/space/69581/...`）へ到達したが、77 件のコメントがあるページで `<aside>` 内の `Subscribe` ボタンを押せず `/f/space` へ戻ってから購読したため不一致。改善案: 大規模ページのゾーンルーティング（`routeZonesIfLarge`）でヘッダー／サイドバーの主要アクション（`Submit`・`Subscribe` 等）が落ちないか確認する。
- **タスク `600`（NG・投稿先フォーラム選択差）:** `POST 302 /submit` でタイトル `"what is the recommended console to buy these days?"` を `f/gaming`（forum `10048`）へ正常投稿したが、評価期待フォーラムとの差異により NG（ホスト側のフォーラム選定課題）。なお途中の `.jpg` 単体ページでの `aux_visual_read` 3 連続空転は `d43f4a1` で修正済み。

### Batch 8 (`reddit`, 10 タスク) — 初回 8/10 → `9d06a23` 再検証後 **10/10 OK（100.0%）**
- **wiz-browser / 検証環境エラー:** 初回で完了した 8/8 件（`66, 605, 620, 630, 640, 645, 719, 725`）は全問合格（100%）。特に `d43f4a1` の `<button type="submit" value="...">` ラベル修正により、`719`（特定ユーザーの全投稿を Like）と `725`（全投稿を DisLike）がいずれも **1 attempt で即合格**した。
- **タスク `625`, `731`（初回 20 分タイムアウト `incomplete` → `9d06a23` 再検証で 2/2 OK）:** 両タスクとも外部広告サイト巡回後の `browser_session(close)` が `stopHar()` で 17 分超ハングし、`731` では `restart: true` 時の `allow_domains: ["localhost"]` も無視されていた。`9d06a23` で両不具合を修正した結果、再検証（`wa100-b8-retest625-731`）は 2 件合計 5 分 50 秒で **2/2 合格**し、Batch 8 は **10/10（100%）**・`reddit` 20 タスク合計 **17/20（85.0%）** を達成。
- **非バグ改善案（メモ）:** [src/agent/facts/candidates.ts](../../src/agent/facts/candidates.ts) の `classifyZone()` で `subscribe` が `FOOTER` 扱い・`region === "nav"` が `nav#2` に一致しないため、大規模ページ（170+ 要素）で `Submit` や `<aside>` 内の `Subscribe` がゾーンルーティングで埋もれやすい点を確認（golden 変更を伴うため本 100 タスク検証後の改善候補として記録）。

### Batch 9 (`gitlab`, 10 タスク) — **8/10 OK（80.0%）** (`44, 132, 168, 259, 293, 389, 418, 448`)
- **wiz-browser / 検証環境エラー:** 0 件（全 10 件 `run_end` 到達・全件 attempt 1 完了、所要 12 分 57 秒、ホスト総トークン 842K、RETRIEVE **4/4 = 100%**、MUTATE **3/4 = 75.0%**、NAVIGATE 1/2）。
- **タスク `102`（NG・ラベル条件／`read_list` 先行発火）:** セッション 1（`mode: "read_only"`）で goal に `"issues list"` が含まれていたため、フィルタ適用前に `auto_scan (read_list)` が発火して `READ_ONLY ("Next")` に 3 回当たった。その後セッション 2（`mode: "normal"`）で `http://localhost:8023/a11yproject/a11yproject.com/-/issues?state=opened&label_name[]=help%20wanted`（HTTP 200・8 件表示）まで到達したが、課題文「labels related to help wanted」の評価期待ラベルまたは URL 条件との差異で NG。
- **タスク `475`（NG・可視性設定または仕様差）:** 5 ステップで `New project` → `Create blank project` → `Project name = chatgpt_plugin` → README 初期化解除 → `Create project`（`POST 302 /projects`, `project[visibility_level]=20`）まで正常完走したが、可視性（Public vs Private 等）または評価条件との差異により NG（wiz-browser 操作自体の不具合なし）。

### Batch 10 (`gitlab`, 10 タスク) — **6/10 OK（60.0%）** (`156, 173, 349, 394, 533, 784`)
- **wiz-browser / 検証環境エラー:** 0 件（全 10 件 `run_end` 到達、`errs=0`、最大レイテンシ 3.6 秒、所要 17 分 19 秒、ホスト総トークン 874K、RETRIEVE **3/4 = 75.0%**、NAVIGATE 1/2、MUTATE 2/4）。`gitlab` 20 タスク（B9–B10）合計は **14/20（70.0%）**、不具合 0 件。
- **タスク `308`（NG・回答形式差）:** 3 ステップで `primer/design` の Contributors ページに到達し最多コミッター `"Shawn Allen"` を正しく特定したが、GitLab のユーザー名（handle）ではなく表示名を返答したため不一致（ホスト側の回答形式差）。
- **タスク `339`（NG・ラベル名差）:** `http://localhost:8023/a11yproject/a11yproject.com/-/issues?scope=all&state=opened&label_name[]=bug`（HTTP 200・3 件表示）まで到達したが、リポジトリ側のバグ系ラベル名または URL 条件との差異で NG（ホスト側のフィルタ値指定差）。
- **タスク `446`（NG・対象 Issue の取り違え）:** `PUT 200 /a11yproject/a11yproject.com/-/issues/1026.json`（`assignee_ids: [2264]`）で `Roshan Jossy (@Roshanjossey)` へのアサイン操作自体は正常完了したが、404 関連 Issue が複数ある中で `#1026`（`"Creating valid and accessible links" returns 404`）を選び別 Issue（`#1478` 等）を選ばなかったため NG。
- **タスク `661`（NG・対象リポジトリ／本文差）:** `POST 302 /convexegg/chatgpt/-/issues` でタイトル `"Connection refused"` の Issue `#1` 作成自体は正常完了したが、対象リポジトリの選択または説明文の有無との差異で NG。

---

## 100 タスク完走後の横断的な改善案（非バグ・優先度順）

100 タスク（`shopping` 30 + `shopping_admin` 30 + `reddit` 20 + `gitlab` 20）および R2 再検証の結果から抽出した、サイト横断で効く改善案 5 点：

1. **【対応済み（`5cf544e`）】外部リンク／画像直リンクの候補ヒント付与（優先度: 最高・低リスク）**
   - **根拠タスク:** B7 `409, 595, 600`、B8 `625, 731`（ニュース／フォーラム／検索系サイト全般）。投稿タイトルリンクが外部サイト（403 / 広告ページ / `chrome-error://`）や単体画像（`.jpg`）へ飛ぶにもかかわらず、候補ラベルだけではサイト内スレッド（`N comments`）と区別できず繰り返し外部へ逸脱していた。
   - **実装:** [assets/snapshot/actions.js](../../assets/snapshot/actions.js) で別オリジンリンクに `ext`（ホスト名のみ・パス/クエリ非公開）、直リンク画像/PDF に `media`（`"image"` / `"pdf"`）を付与し、[src/agent/facts/candidates.ts](../../src/agent/facts/candidates.ts) の候補サマリへ表示。[src/mcp/schemas.ts](../../src/mcp/schemas.ts) の `allow_domains` 説明にもリンク多用サイトでの活用案内を追記（[tests/facts-state-guards.test.ts](../../tests/facts-state-guards.test.ts)・[tests/browser/observe-freshness.test.ts](../../tests/browser/observe-freshness.test.ts) にテスト追加）。
2. **【対応済み（`5cf544e`）】大規模ページでのゾーン分類修正（`classifyZone` の `nav#N` / `aside` / `subscribe` 扱い）**
   - **根拠タスク:** B7 `595`（77 コメントのスレッド画面で `<aside>` 内の `Subscribe` に到達できず）、B8 `625`（174 要素のフォーラム一覧で `nav#2` 内の `Submit` が埋もれて 30 ステップ空転）。
   - **実装:** [src/agent/facts/candidates.ts](../../src/agent/facts/candidates.ts) の `classifyZone()` で、(a) `FOOTER` の `subscribe` マッチを `footer` 領域（`/^footer(?:#|:|$)/`）またはニュースレター文脈に限定し、(b) ルート `nav` / `header`（`/^nav(?:#|:|$)/`・`/^header(?:#|:|\/nav)/`）を `CATEGORY_MENU`、サイドバー（`/^aside(?:#|:|$)/`）を `SIDEBAR_FILTERS` に分類。[tests/golden/cases.json](../../tests/golden/cases.json) は `hotel_read` の `header` / `header/nav` リンクが `CATEGORY_MENU` へ移動した 2 行のみ更新（pre-commit: `npm run check` + 単体 72 ファイル 843 テスト全通過）。
   - **実測検証（`5cf544e`、`runs/webarena/wa100-p12-5cf544e-reddit`、`reddit` 5 タスク `--serial --reset-serial`、所要 9 分 29 秒、全 5 件 `run_end`、2/5 OK）:**
     - **`409`（B7 NG → OK、attempt 1）:** 外部エラーページへ落ちず `bookshop.org` 担当者コメントへの返信を完走。
     - **`635`（未実施 21 番目テンプレート、OK、attempt 1）:** 外部リンク・画像ページ踏破 0 回、`/f/headphones` 到達直後に `nav#2` の `Submit` を即クリックして投稿成功。
     - **`625`（挙動大幅改善、6 ステップ・attempt 1、外部 0 回）:** 以前は 59 ステップ・3 attempts・外部サイト 10+ 巡回・20 分タイムアウトだったが、`/f/technology` 到達直後に `zone_route` が `CATEGORY_MENU` を 1 位に選び、1 手で `nav#2` の `Submit` を押して計 6 ステップで投稿完走（NG 要因は投稿先フォーラム選定差のみ）。
     - **`595`（ゾーン改善確認、NG 継続）:** `/f/space/hot` で `zone_route` が `SIDEBAR_FILTERS` を 1 位に選び `<aside>` 内の `Subscribe` を confidence=1.00 で即クリックできた。一方、一覧画面で `media=image` 付きタイトルリンクが依然クリックされた点（候補選定で `media=image` / `ext=` の優先度調整は未実施）と、最終的にフォーラム一覧から購読した点が残課題。
     - **`600`（NG 継続・非バグ）:** 外部リンク踏破 0 回・9 ステップで `f/gaming` へ正常投稿（B7 と同じく投稿先フォーラム選定差）。
3. **【対応済み（`a0e9eec`）】純粋 `NAVIGATE`／フィルタ適用前の `read_list` 先行発火と `READ_ONLY` 再発ループ抑止**
   - **根拠タスク:** B9 `102`、B10 `339`（`"issues list"` を含む遷移・フィルタ目標でフィルタ適用前に `auto_scan (read_list)` が発火し、`READ_ONLY ("Next")` を 3 連続で繰り返した）。
   - **実装:** [src/agent/scans.ts](../../src/agent/scans.ts) に `isPureNavigationFilterGoal()` を追加し、データ抽出語を含まないフィルタ付き遷移目標では `read_list` をスキップ。さらに `executeListScanMode()` で `res.outcome`（`READ_ONLY`）時は `plan.scanned` を保持して同一 URL での再発ループを防止し、[src/service/do-session.ts](../../src/service/do-session.ts) でホストが `allow_controls` を明示追加した場合のみ `read_list\n` の履歴を解除するよう対応（[tests/facts-state-guards.test.ts](../../tests/facts-state-guards.test.ts) に単体テスト追加）。
   - **実測検証（`a0e9eec`、`runs/webarena/wa100-p345-a0e9eec-gitlab`、`gitlab` `102, 339`、`--parallel 1`）:** `102` は `scans=0`・`READ_ONLY=0`・4 ステップ・単一セッションで完走（前回の `read_list` 誤発火＋`READ_ONLY ("Next")` 3 連続ループを完全解消）。`339` も `READ_ONLY ("Next")` 0 回で 6 ステップ完走（2 件合計 169K トークン；合否 0/2 はラベル名／URL 条件差）。
4. **【対応済み（`a0e9eec`）】AJAX 変更後の画面外 DOM 追記の 1 行要約フィードバック**
   - **根拠タスク:** B5 `491`（R2 の `022b852` で `Submit Comment` の `POST 200` + `doc_text_sig` 変化検知は機能したが、追記されたコメント履歴がビューポート外のため Jev が未送信と誤認し 6 連続クリック）。
   - **実装:** [assets/snapshot/main.js](../../assets/snapshot/main.js) に重複排除済みの軽量可視行配列 `doc_lines`（最大 250 行×120 文字、`marker`・Jev `compactPage` には非混入）を追加し、[src/agent/facts/diff.ts](../../src/agent/facts/diff.ts) の `addedOffscreenText()` で同一 URL・同一ビューポートのまま `doc_text_sig` が変化した際の画面外新規追記を 1 行抽出。[src/agent/execute.ts](../../src/agent/execute.ts) で変更系操作後に `OFFSCREEN_UPDATE` ノートとして Jev 履歴へ通知（[tests/facts-state-guards.test.ts](../../tests/facts-state-guards.test.ts) に単体テスト追加、golden 変更なし）。
5. **【対応済み（`a0e9eec`）】EC 商品グリッド走査（`read_list`）後の `aux_extract` 精度向上（`shopping` 底上げ）**
   - **根拠タスク:** `shopping` は 4 サイト中もっとも低い 18/30（60.0%、R2 17/30 = 56.7%）。B1 `124`、B3 `279, 284` の検索ノイズ混入や `NAVIGATE` の商品選択揺れ（`158, 238, 260, 269`）。
   - **実装:** [src/scans/auto-scan-rows.ts](../../src/scans/auto-scan-rows.ts)・[src/scans/auto-scan.ts](../../src/scans/auto-scan.ts) で同一オリジンの商品リンク `href` を取得して `formatScannedList()` に付与し、[src/agent/aux-client.ts](../../src/agent/aux-client.ts) の `extractWithAuxLlm()` にカテゴリ不一致ノイズの除外と、一覧本文に仕様記載がない候補の URL 明記ルールを追加（[tests/auto-scan.test.ts](../../tests/auto-scan.test.ts)・[tests/browser/auto-scan.test.ts](../../tests/browser/auto-scan.test.ts) で検証済み）。
   - **実測検証（`a0e9eec`、`runs/webarena/wa100-p345-a0e9eec-shopping`、`shopping` `124, 279, 284`）:** 全 3 件 `run_end`（0/3 OK）。`279` は 2 ステップで 182 件／15 ページを URL 付きで走査し `aux_extract` で Sony ヘッドホンを抽出（`complete=false` の 15 ページ上限がボトルネック）。`124`・`284` は `read_list` 未発火の直接検索経路で完了。

---

## 横断的な改善案（非バグ・対応状況とレビュー結果）

> **更新（2026-12-28 12:37 JST、コミット `022b852`）:** 下記 6 件のうち **4 件を対応済み、1 件を一部対応済み、1 件を未対応** としてコミット済み。レビュー時の追補修正（ボタン型 `<input>` 除外、Magento サイドバー／パンくず／ページネーション除外、カード内 `<li>` 重複抽出防止、`AFTER_WAIT_JS` の無限スクロール修正）を含め、`npm run check`・`npm run test:unit`（pre-commit）・関連ブラウザテストすべて通過（`tests/golden/` 変更なし）。

1. **【対応済み（`022b852`）】同一親ラベル配下の複数入力欄（`street[0]` / `street[1]` 等）の識別ラベル強化（B3: `571`, B6: `538`）**
   - [assets/snapshot/elements.js](../../assets/snapshot/elements.js) に `fieldGroupLabel()`（親 `<label>` / `<fieldset><legend>` の共有ラベル＋連番 `(2)` 補完、複数ラベル時の打ち切り、`autocomplete` フォールバック、ボタン型 `<input>`（`submit`/`button`/`reset`/`image`）の除外）を追加。[tests/accessible-name.test.ts](../../tests/accessible-name.test.ts) に単体テスト追加。
2. **【対応済み（`022b852`）】Magento 検索商品グリッドへの `read_list` 対応（B1: `124`, B3: `226, 279, 284`）**
   - [src/scans/auto-scan-rows.ts](../../src/scans/auto-scan-rows.ts)・[src/scans/auto-scan.ts](../../src/scans/auto-scan.ts)・[src/agent/scans.ts](../../src/agent/scans.ts) で商品カード `.item` / `li`・汎用繰り返しカード・カンマ区切り価格（`$1,299.00`）・`Page Next` ページネーションに対応し、`LIST_GOAL_CUE_RE` で非価格ページをゲート。
   - **追補修正:** `CHROME_SELECTOR` に `[role="complementary"]`, `.sidebar`, `.breadcrumbs`, `.pages`, `.pagination`, `.pager`, `.toolbar`, `.site-footer` を追加し、`HAS_SCANNABLE_LIST_JS` でも `CHROME` 内要素を除外。カード内ネスト `<li>` の重複抽出防止とパス 3 のローカル `Set` 化、さらに `scanEntireList()` の `AFTER_WAIT_JS` が未フィルタ件数と `snap.rows.length` を比較して無限ループする不具合を `beforeWait` / `afterWait` 差分比較に修正。[tests/auto-scan.test.ts](../../tests/auto-scan.test.ts)・[tests/browser/auto-scan.test.ts](../../tests/browser/auto-scan.test.ts) で検証済み。
3. **【対応済み（`022b852`）・要観察】AJAX ミューテーション（`?isAjax=true`）後の完了待機と変化検知（B5: `491`）**
   - `Browser.observe()` には既存の `PendingTracker` + `settlePage()`（in-flight XHR/fetch 最大 5 秒＋DOM 静止待ち）が存在することを確認したうえで、[assets/snapshot/main.js](../../assets/snapshot/main.js) に全ドキュメント可視テキストハッシュ `doc_text_sig` を追加して [src/agent/guards.ts](../../src/agent/guards.ts) の `samePage()` で比較。さらに [src/agent/execute.ts](../../src/agent/execute.ts) で変更系アクション時に `browser.sentRequest()` が `true` なら `page_changed = true` とし `sent_request: true` を記録。[tests/facts-state-guards.test.ts](../../tests/facts-state-guards.test.ts) と [tests/browser/sent.test.ts](../../tests/browser/sent.test.ts)（150ms 遅延 AJAX 応答込み）で検証済み。
   - **観察点:** 背景の非変異 `POST`（解析・GraphQL 等）が多いサイトで `stuck()` が遅れないか実測で監視する（`actionLooping` 6 回と `blur_revert` 上書きは維持）。
4. **【対応済み（`022b852`）】マルチセッション実行時の WebArena HAR 統合（検証基盤: `research/webarena/har.ts`、B6: `501, 538`）**
   - [research/webarena-wiz-browser.ts](../../research/webarena-wiz-browser.ts) で MCP worker 単位の `runId` を発行し、[research/webarena/har.ts](../../research/webarena/har.ts) の `.har-sessions.json` に同一 run の HAR を記録、`materializeHar()` / `finalizeHar()`（[har-trim.ts](../../research/webarena/har-trim.ts)）で同一 `run_id` の複数 HAR を統合。再実行や未記録 CLI 実行の汚染防止も維持（[tests/research-webarena.test.ts](../../tests/research-webarena.test.ts)）。
   - **軽微な残余:** [report.ts](../../research/webarena/report.ts) と [html.ts](../../research/webarena/html.ts) のリンク先表示のみ `newestHarFile()` のまま（採点本体 `eval.ts` は統合済み `network.har` を使用）。
5. **【一部対応済み（`022b852`）】ホスト向けツール説明・エラー誘導の改善（B1: `521`, B3: `689`, B4: `62`）**
   - [src/mcp/schemas.ts](../../src/mcp/schemas.ts) の `checks` 説明へ `field:` / `checked:` の使い分けを追記、[src/check/kinds/text.ts](../../src/check/kinds/text.ts) にフォーム値一致時の `field:` 誘導ヒントを追加（[tests/check.test.ts](../../tests/check.test.ts)）、[src/agent/readonly.ts](../../src/agent/readonly.ts) の拒否文言を `allow_controls: [...]` に更新（[tests/policies.test.ts](../../tests/policies.test.ts)）。
   - **残課題:** ログイン済みアカウント操作でアカウント自身のメール／設定画面を優先する誘導（B1: `521`）は未対応。
6. **【対応済み（`d92856b`）】注文完了画面等での `aux_visual_read` の `stop` 誤判定抑制＋`491` 起因の追加改善**
   - [assets/snapshot/elements.js](../../assets/snapshot/elements.js): `accessibleName()` で CSS 非表示子要素（`display:none` / `visibility:hidden` / `opacity:0`）を除外（Shadow DOM の `<slot>`・`display:contents` および `aria-labelledby` 参照は維持）。Magento Admin タブの非表示エラー文言混入を根本解消（[tests/accessible-name.test.ts](../../tests/accessible-name.test.ts)）。
   - [src/agent/aux-visual.ts](../../src/agent/aux-visual.ts): 完了・確認メッセージ表示時に `"stop"` ではなく `"answer"` を返すルールを追加。さらに `recoverStuck()` からの `"continue"` ヒント時に `recovery` ノート（`AUX_VISUAL_HINT`）を積んで `stopReason()` をリセットし、1 attempt あたり最大 2 回に上限設定（0 アクションでの 4 連続空転を修正、[tests/auto-drilldown-visual.test.ts](../../tests/auto-drilldown-visual.test.ts)）。
   - [src/agent/aux-drilldown.ts](../../src/agent/aux-drilldown.ts): 書込・単一対象操作での過剰ドリルダウン抑止をプロンプトに追加し、`after !== "answer"` で解決失敗時に誤って `GOAL_REPORTED` を返さず `{ reobserve: true }` で継続するよう修正。
   - [src/browser/telemetry.ts](../../src/browser/telemetry.ts): ネイティブ JS `dialog`（`alert` / `confirm` / `prompt`）を `consoleMessages()`（`level: "dialog"`）に記録して自動 dismiss。
   - [src/mcp/schemas.ts](../../src/mcp/schemas.ts): 提案 5 残課題（ログイン済みアカウント操作ではアカウント自身の設定・メールを優先）を `values` 説明へ追記。
   - [research/webarena/har.ts](../../research/webarena/har.ts)・[report.ts](../../research/webarena/report.ts)・[html.ts](../../research/webarena/html.ts): `displayHarFile()` を追加し、マルチセッション統合時にレポート／HTML の HAR リンクが統合済み `network.har` を指すよう統一。
   - **単独再検証（`491` on `d92856b`、`runs/webarena/wa100-retest491-d92856b`）:** タブラベルが純粋な `'Comments History'` / `'Information'` に正常化し、`Submit Comment` 重複送信（10 回 → 1 回）と `aux_visual_read` 4 連続空転（4 回 → 0 回）が完全に解消。なお `491` 自体は注文一覧で Sarah Miller の対象注文を絞り込まず先頭行を開いたため NG（ホスト／検索絞り込み課題）。

---

## R2 再検証（`022b852`、B1〜B6 全 60 タスク）

- **実施時刻:** 2026-12-28 12:38–14:02 JST
- **コミット:** `022b852`（`v3/zero-base`、クリーン worktree から実行）
- **実行条件:** R1 と完全同一（`--agent claude --model sonnet --shared-browser`、`WIZ_BROWSER_AUX_LLM=1`、`WIZ_BROWSER_AUX_VISION=1`、MUTATE 18 件は `--serial --reset-serial`、`shopping` 停止後に `shopping_admin` 実行）
- **総合成績（60 タスク）:** **43 / 60（71.7%）**（R1 初回 42/60 → R1 修復後 43/60 と同水準、全 60 件 `run_end` 到達・システムエラー 0 件）
  - **`shopping`（B1–B3）:** **17 / 30（56.7%）**（前回 18/30 = 60.0%、`MUTATE 6/9`, `RETRIEVE 8/13`, `NAVIGATE 3/8`）
  - **`shopping_admin`（B4–B6）:** **26 / 30（86.7%）**（前回 25/30 = 83.3%、`RETRIEVE 18/19 = 94.7%`, `NAVIGATE 2/2 = 100%`, `MUTATE 6/9 = 66.7%`）

| Batch | サイト | R1 修復後 OK/10 | R2 (`022b852`) OK/10 | 改善（NG→OK） | 後退（OK→NG） | R2 NG タスク | 出力ディレクトリ |
|---|---|---:|---:|---|---|---|---|
| B1 | `shopping` | 5/10 | **5/10** | `146` | `260` | 47, 124, 141, 260, 521 | `runs/webarena/wa100-r2-022b852-shopping` |
| B2 | `shopping` | 8/10 | **8/10** | `21` | `158` | 158, 436 | `runs/webarena/wa100-r2-022b852-shopping` |
| B3 | `shopping` | 5/10 | **4/10** | `571` | `238`, `269` | 226, 238, 269, 279, 284, 689 | `runs/webarena/wa100-r2-022b852-shopping` |
| B4 | `shopping_admin` | 9/10 | **9/10** | — | — | 62 | `runs/webarena/wa100-r2-022b852-admin` |
| B5 | `shopping_admin` | 8/10 | **9/10** | `486` | — | 491 | `runs/webarena/wa100-r2-022b852-admin` |
| B6 | `shopping_admin` | 8/10 | **8/10** | — | — | 501, 538 | `runs/webarena/wa100-r2-022b852-admin` |
| **合計** | **2 サイト** | **43/60 (71.7%)** | **43/60 (71.7%)** | **4 件 (`21,146,486,571`)** | **4 件 (`158,238,260,269`)** | **17 件** | — |

### 改修内容ごとの実測効果と観察事項

1. **同一親ラベル配下の複数入力欄（`fieldGroupLabel`）:**
   - **`571`（NG → OK）:** `Street Address: Line 2` を正しく識別・入力して 11 ステップで保存成功。
   - **`538`（ログ確認）:** `step 5: FILL 'Street Address (1)'`、`step 6: FILL 'Street Address (2)'` と 2 行目住所欄のラベル識別は狙い通り完全に解消（NG の残因はホストが Billing `address_id/598` ではなく Shipping `address_id/597` を編集した判断ミス）。
2. **Magento 検索商品グリッドへの `read_list` 対応:**
   - **`279`:** 検索実行直後に `auto_scan (read_list)` が **2 ステップで 182 件 / 15 ページ** を一気に走査完了（R1 の 30 ステップ迷走から大幅短縮、サイドバー混入なし）。NG 残因は 182 件からの条件抽出精度。
   - **`284`:** `read_list` が 180 件 / 15 ページを正常走査したが、ホストが検索語を変えながら 4 回走査して予算を消費（非バグ・ホスト側探索戦略）。
   - **後退 4 件（`158, 238, 260, 269`）:** いずれも `shopping` の `NAVIGATE`（商品ページ選択）で、`read_list` は発火しておらず実行ごとの揺れ（別商品ページ選択）によるもの。
3. **AJAX 変化検知（`doc_text_sig` + `sent_request`）:**
   - **`491`（NG 継続・重要な知見）:** `step 7: CLICK 'Submit Comment'` で `changed=True, sent=True` になったが、新コメントが現在タブのビューポート内に表示されないため、Jev が未送信とみなして `Submit Comment` を再クリックし続け、最終的に 6 連続クリックの `actionLooping` で停止（計 54 ステップ・`sent=15`）。`page_changed=true` だけでは「コメント送信済み」と Jev に伝わらず、逆に `stuck`（3 回）より停止が遅れた。今後 `Submit Comment` 後の確認には、AJAX 応答後の画面外追加テキスト差分を Jev へ 1 行要約で伝える等の工夫が有効。
4. **マルチセッション HAR 統合（`.har-sessions.json`）:**
   - 2 セッション以上を開いたタスク（`269, 284, 436, 794` 等）で同一 `run_id` のマニフェスト記録・HAR 統合がエラーなく動作することを確認。
5. **ホスト向け `checks` 説明・`text:` ヒント・`allow_controls`:**
   - `689` は 2 ステップでフォーム入力まで完了し `INCONCLUSIVE` 空転は解消（NG 残因は未送信下書き検証に対するホストの終了手順）。
   - `shopping_admin` の `RETRIEVE` は **18/19（94.7%）**、`NAVIGATE` は **2/2（100%）**、`B5` は **`486` 改善により 9/10** と高水準を達成。
