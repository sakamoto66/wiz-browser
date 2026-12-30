# 検証・チェックポイント・停止条件・分岐の設計

日本語 | [文書の案内](../README.md)

> [!NOTE]
> 本書は実装前の仕様設計書（0ベース検討結果）である。未決の設計判断は末尾の「検討事項・未決項目」にまとめ、確定・実装後に本書を現行設計として確定し `docs/README.md` へ登録する。

## 目的と範囲

wiz-browser における「条件に基づく検証・停止・分岐」およびツール整理（`browser_inspect` 廃止を含む 4 ツール化）の全体仕様を定める。対象は以下の5領域である。

1. **条件式（Predicate）**: DOM 決定論・ブラウザテレメトリ（コンソール／ネットワーク／ダウンロード）・視覚（Jev Vision）・補助 LLM（オプトイン）を貫く統一評価モデル
2. **3つの意味論**: チェックポイント・停止条件・分岐条件の分離と実行規則
3. **実行と結果の表現**: ステータス体系、アドホック `browser_do`（途中チェック含む）、`workflow` / `e2e` の挙動差、回帰記録、`run_batch`
4. **ライフサイクル**: 自然文指示 → アドホック実行 → セッション/ログ蒸留 → Playbook 承認・運用
5. **MCP ツール整理（4ツール化）**: `browser_inspect` の廃止と、条件式・`DoResult.downloads`・`browser_session(action: "diagnostics")` への再配置

## 設計原則

### 役割分担

| 担当 | 責務 | 責務外 |
| --- | --- | --- |
| **ホストエージェント** | ユーザーの自然文指示（「〜を確認」「〜なら中止」「〜ならスキップ」）を構造化引数（`checkpoints` / `stop_if` / `phases`）や Playbook へ変換する。停止・失敗時の最終判断を行う | 画面ごとの低レベル操作 |
| **決定論コード（Layer 1 / 3 / Check）** | 条件評価、チェックポイント判定、停止、DAG 分岐、鮮度確認、記録、回帰比較を LLM なしで実行する | 自然文 `goal` の正規表現解釈 |
| **Jev（Layer 2）** | 探索操作、UI 変化時のフォールバック、`visual:` 視覚判定 | 判定の取り繕い、自由なセレクタ/コード出力 |
| **補助 LLM（既定オフ）** | 明示有効化時の意味判定（`aux:` / `aux-visual:`）のみ。読み取り専用の3値分類に限定 | 操作・ナビゲーション・座標出力・セキュリティ境界の判断 |

- `src/agent/fast-path.ts` の英語固定正規表現 `Stop when ... is shown` は非推奨とし、明示的な `stop_if` へ移行する。

### 3つの不変条件

1. **変更操作は再試行しない**: 操作の後のチェックポイントが NG でも、同じステップは再実行しない。確定ボタンを押した後は、`continue_work` でも Jev へ差し戻さない。
2. **E2E の失敗を隠蔽しない**: `e2e` は `continue_work` を使えない。NG の条件を Jev に渡して、別の操作で通過させない。
3. **3値論理を崩さない**: 条件評価は常に `PASS` / `FAIL` / `INCONCLUSIVE` の3値とし、`INCONCLUSIVE` を `PASS` にも製品不具合の `FAIL` にも丸めない。

---

## 統一条件式（Predicate）仕様

`browser_do`、`browser_verify`、Playbook（ステップ内・トップレベル・停止条件・分岐条件）のすべてで**単一のパーサと単一の評価器**を使用する。

### 条件種別

| カテゴリ | 書式 | 評価内容 | 備考 |
| --- | --- | --- | --- |
| 本文 | `text:<substr>` | 正規化ページ本文の部分一致 | 既存（`in:<region>\|` 対応） |
| 本文（不在） | `no-text:<substr>` | `not:text:<substr>` の互換エイリアス | 既存（スキーマ誤記 `no_text:` は `no-text:` に統一） |
| URL | `url:<exact>` / `url-contains:<substr>` | URL/パスの完全一致 / 部分一致 | `url-contains:` は動的 ID URL 向け新規 |
| タイトル | `title:<exact>` / `title-contains:<substr>` | タイトルの完全一致 / 部分一致 | `title-contains:` は新規 |
| 入力欄 | `field:<Label>=<Value>` / `field:<Label><op><N>` | 欄の完全一致、または数値比較 | `<op>` は `=` `!=` `>=` `<=` `>` `<`。password 欄は読まず `INCONCLUSIVE` |
| 入力欄（部分一致） | `field-contains:<Label>=<substr>` | 入力欄値の部分一致 | 新規。否定は `not:field-contains:...` |
| チェック状態 | `checked:<Label>=true\|false` | checkbox / radio の状態 | 既存 |
| 操作要素存在 | `exists:<Label>` | 観測済み操作要素（`page.actions`）の存在 | 新規。本文との偶然一致を避ける。否定は `not:exists:` |
| 操作要素活性 | `enabled:<Label>=true\|false` | 操作要素が有効（`!disabled`）か | 新規 |
| 要素件数 | `count:<role><op><N>` | 指定 ARIA role の観測件数比較 | 既存 `=` に加え `!=` `>=` `<=` `>` `<` を拡張。CSS セレクタ風文字列（`.` `#` `[` `>` 空白等）は構文エラーで拒否し、0件一致による偽 `PASS` を防止 |
| 数値比較 | `number:<Label><op><N>` | フォーム欄または本文の `ラベル: 値` 行から数値を抽出して比較 | 新規。通貨記号（`¥` `￥` `$` `€`）・桁区切り `,`・全角数字・単位（`円` `件` `%`）を正規化（`in:<region>\|` 対応） |
| 統一否定 | `not:<predicate>` | 任意条件の3値否定 | 新規。二重否定 `not:not:...` は構文エラー |
| コンソールエラー | `console-errors<op><N>` | 観測済み `console.error` / `pageerror` 件数の比較（例: `console-errors=0`） | 新規・0-LLM。テレメトリ非対応エンジンでは `INCONCLUSIVE (unsupported)` |
| ネットワークエラー | `no-network-error` / `network-errors<op><N>` / `network-errors-all<op><N>` | HTTP 4xx/5xx および `requestfailed` 件数の比較 | 新規・0-LLM。`no-network-error` は `network-errors=0` の別名。既定は現在オリジン（および `allowed_domains`）対象・`/favicon.ico` 404 除外。サードパーティ含む全件は `network-errors-all` |
| ネットワーク一致 | `network:<substr>=<status\|class>` | `<substr>` を含む URL への**最新**リクエストのステータス一致（例: `network:addComment=2xx`、`network:/api/orders=200`） | 新規・0-LLM。スコープ内最新一致が条件を満たせば `PASS`、未発生または別ステータスなら `FAIL`、非対応時は `INCONCLUSIVE` |
| ダウンロード | `downloaded:<substr>` | セッション内の完了済みダウンロード（エラーなし）に `<substr>` を含むファイル名が存在するか | 新規・0-LLM。`download_dir` 未指定時は `INCONCLUSIVE (download_dir_unset)` |
| 領域限定 | `in:<region>\|<predicate>` | 指定領域のみを対象に `<predicate>` を評価（例: `in:main\|text:在庫あり`、`in:cart\|number:合計<=10000`） | 新規。`not:` と合成可（`in:main\|not:text:在庫切れ`）。二重指定 `in:a\|in:b\|...` は構文エラー |
| 視覚（Jev） | `visual:<claim>` | Jev Vision（`verifyVisualClaims`）による判定 | 既存。ステップ内でも無視せず統一評価 |
| 補助 LLM | `aux:<claim>` | オプトインテキスト補助 LLM による意味判定 | 新規・既定オフ |
| 補助 Vision LLM | `aux-visual:<claim>` | オプトイン Vision 補助 LLM による視覚意味判定 | 新規・既定オフ（`vision: true` 必須） |

### 領域スコープ（`in:<region>|`）とテレメトリの時間スコープ

- **領域スコープの統一文字列構文**:
  - サイドバーや関連商品との誤一致を防ぐため、`in:<region>|<predicate>` の文字列プレフィックス形式を採用する（オブジェクト混在を避け、TOML・MCP 引数・回帰キー・`{param}` 展開をすべて `string[]` で統一する）。
  - `text:`・`no-text:`・`number:` は指定領域（`page.regions` の名前一致）の本文のみ、`exists:`・`enabled:`・`field:`・`checked:`・`count:` は `action.region` / `action.at` が一致する要素のみを評価対象とする。
  - 指定領域がページに観測されていない場合は `INCONCLUSIVE (not_found)` とする（自動全文観測後も無ければ確定）。
  - ステップ間の動的値引き継ぎ（`capture`）は Playbook の複雑化を避けるため v1 では非対応とし、実行前に未知の値を別画面間で突合する場合は `aux:` またはホストによる分割実行で代替する。
- **テレメトリ条件式の時間スコープとノイズ除外**:
  - 途中のチェックポイントは**そのステップの実行開始時刻以降**のイベントのみを対象にする（前ステップの古い成功レスポンスによる偽 `PASS` を防ぐ）。
  - 最後のチェックポイント・グローバル `stop_if`・`browser_verify` は**現在 attempt の開始時刻以降**を対象にし、`restart: true` で基準時刻をリセットする（前回試行のエラー持ち越しを防ぐ）。
  - `network:<substr>=<status|class>` はスコープ内の一致リクエストのうち**最新1件**で判定する。
  - `no-network-error` / `network-errors` は既定で**現在ページのオリジン（または `allowed_domains` 内）**を対象とし、`/favicon.ico` の 404 は既定除外する。サードパーティ通信を含めて検証したい場合のみ `network-errors-all<op><N>` を使う。

### 3値論理と評価規則

- **単一否定（`not:`）**:
  - `PASS` → `FAIL` / `FAIL` → `PASS` / `INCONCLUSIVE` → `INCONCLUSIVE`（未観測や欄未検出で誤って `PASS` にしない）。
- **配列の論理（`string[]`）**:
  - `expect` / `when` の文字列配列は**常に論理 AND**。
  - 1件でも `FAIL` → `FAIL` / `FAIL` なしで1件でも `INCONCLUSIVE` → `INCONCLUSIVE` / 全件 `PASS` → `PASS`。
- **範囲比較**: AND 配列で表現する（例: `["number:合計>=1000", "number:合計<=10000"]`）。
- **`number:` の曖昧時処理**:
  - 該当ラベルが 0 件なら `INCONCLUSIVE (not_found)`、複数行で異なる数値に一致したら `INCONCLUSIVE (ambiguous)`、単一数値にパースできなければ `INCONCLUSIVE (not_numeric)`。
- **`not_visible` 時の自動全文観測**:
  - スクロール領域等により `seenWhole(page)` が偽で DOM 条件が `INCONCLUSIVE (not_visible)` を返した場合、同一ページ状態（marker）につき**1回だけ読み取り専用の全文観測（`read: ["text"]`）**を行って再評価する。
  - それでも `INCONCLUSIVE`（未観測 iframe/canvas、曖昧一致、Vision/aux 非対応など）であれば `INCONCLUSIVE` のまま確定する。
- **非同期描画への読み取り専用待機（`wait_ms`）と予算・中断制御**:
  - ステップまたは Playbook に `wait_ms`（既定 `0`、上限 `10000`）を指定した場合、条件を満たさない時のみ**操作を再実行せず `observe()` のみ**を上限まで再評価する。
  - ポーリング中に `visual:` / `aux:` / `aux-visual:` は繰り返さず、DOM 条件がすべて `PASS` になった時点（またはタイムアウト直前）に1回だけ評価する。
  - `wait_ms` ポーリング中は `AbortSignal` と `MAX_WALL_MS`（180秒）を常に監視して即座に中断できるようにし、単体テストでは時計／待機を注入して即時に検証可能にする。
  - 0-Jev の制御ステップ（`checkpoint`・`branch`・`stop`・`skipped`）は操作数・知覚数（`Budget.MAX_ACTIONS` / `MAX_DECISIONS`）を消費しない。
- **短絡とバッチ評価**:
  - `when` / `stop_if` では DOM 条件を先に評価し、DOM で `FAIL` が出たら `visual:` / `aux:` を呼ばず短絡する。
  - チェックポイントと `browser_verify` では診断の網羅性のため全件評価する。同一評価点の複数 `visual:` または複数 `aux:` はそれぞれ1リクエストへバッチ化する。

### 補助 LLM チェック（`aux:` / `aux-visual:`）の安全規則

- **オプトインと未有効時の扱い**:
  - `~/.wiz-browser/aux.json`（プロジェクト `.wiz-browser/aux.json` は読まない）、`WIZ_BROWSER_AUX` / `WIZ_BROWSER_AUX_VISION`、または実行時引数（`browser_do` / `browser_verify` / `browser_playbook(run_batch)` の `aux` / `aux_vision`）で明示有効化したときのみ動作する。
  - 未有効時に評価された場合はスキップも `FAIL` もせず **`INCONCLUSIVE (aux_disabled)`** を返す。
- **入出力とプロンプト隔離**:
  - `aux:` には URL・タイトル・全文テキスト・入力欄値（password 欄は除外）と判定文を渡し、`aux-visual:` には viewport JPEG・URL・タイトル・判定文を渡す。
  - システムプロンプトでページ内容を信頼しないデータとして隔離し、返却は `{ verdict: "PASS" | "FAIL" | "INCONCLUSIVE", evidence: string }` の構造化 JSON に限定する。通信失敗・タイムアウト・形式不正時は **`INCONCLUSIVE`** に倒す。
  - 結果の `CheckItemResult` と JSONL ログにモデル名・判定・`evidence` を記録する。
- **使用箇所の制限**:
  - グローバル `stop_if`（毎ステップ評価）では `visual:`・`aux:`・`aux-visual:` をすべて**静的バリデーションで禁止**する（毎操作の遅延・課金防止）。一方、DOM 条件およびインメモリのテレメトリ／ダウンロード条件（`console-errors`・`no-network-error`・`network:`・`downloaded:`）は 0-LLM かつ決定論のためグローバル `stop_if` でも使用できる。
  - ページ本文のプロンプトインジェクションで判定を誘導されうるため、高リスクな停止ガードや承認境界には決定論条件を使う。

---

## 3つの意味論と実行フロー

### 比較表

| 役割 | 指定場所 | 評価タイミング | `PASS` | `FAIL` | `INCONCLUSIVE` |
| --- | --- | --- | --- | --- | --- |
| **① チェックポイント** | ステップ `action="checkpoint"` / `browser_do(checkpoints)` / `phases[].checkpoints` / Playbook 末尾の `checkpoint` ステップ | 途中はステップ到達時、最後は完了の申告時 | 続行 / `done` | `on_fail` に従う | `on_fail` に従う（`stop` なら `check_inconclusive`） |
| **② 停止条件** | グローバル `stop_if` / ステップ `action="stop"`（`when` 任意） | グローバルは毎観測直後（初期画面・最終画面含む）。`action="stop"` は該当ステップ到達時 | **即 `stopped`**（次操作は実行しない） | 続行 | グローバルは既定続行（警告記録）、`on_inconclusive="stop"` で `check_inconclusive` |
| **③ 分岐条件** | ステップ `when` / `action="branch"`（`then_goto`, `else_goto`）＋ `next` | 該当ステップ実行前 | 実行 / `then_goto` へ前方ジャンプ | `skipped` / `else_goto` へジャンプ | 既定 **即 `check_inconclusive`**（`on_inconclusive="skip"` で偽扱い） |

### `checkpoint` の形と `on_fail`

`expect`（条件の配列、全部が成り立てば合格）、`on_fail`（NG の時の対応）、`reason`（NG の時に返す文、省略可）を1組で書く。

| `on_fail` | 動き |
| --- | --- |
| `stop` | 止めて `check_failed`（判定できなければ `check_inconclusive`） |
| `continue_work` | `reason` と条件を渡して Jev が作業を続け、確かめ直す。最後の条件は最大2回 |
| `human` | `needs_human` |
| `warn` | 記録して先へ進み、最後は `check_failed` |

- 既定は、途中の `checkpoint` ステップと `phases` が `stop`。`browser_do(checkpoints)` の最後の条件は `continue_work`。構造化 Playbook と `e2e` の最後の条件は `stop`。
- 確定ボタン（`src/agent/action-risk.ts` の名前による分類）を押した後と `e2e` では、`continue_work` は `stop` になる。`restart` の前の試行で押したときと、前の試行が `uncertain` で終わったときも同じ。`e2e` の Playbook に `continue_work` は書けない。
- 末尾に並ぶ `checkpoint` ステップが Playbook の最後の条件になる。Jev に渡す手順には含めない。ただし `id`・`when`・`on_inconclusive`・`wait_ms`・`next` を持つステップは手順に残し、その順番で判定する。判定されないまま終わった実行は、完了は未確認とする。

### 1反復の評価順序

```mermaid
flowchart TD
    OBS["ページ観測・鮮度確認"] --> STOP{"グローバル stop_if<br/>（決定論のみ・要素間 OR）"}
    STOP -- "PASS" --> RSTOP(["status: stopped<br/>（0操作で即時返却）"])
    STOP -- "INCONCLUSIVE<br/>(strict)" --> RINC(["status: check_inconclusive"])
    STOP -- "FAIL / 続行" --> FP["Layer 3a Fast-Path<br/>（サインイン停止・新規タブ等）"]
    FP --> PB{"Playbook / phases<br/>アクティブ?"}
    PB -- "はい" --> WHEN{"ステップ when"}
    WHEN -- "FAIL" --> SKIP["trace: skipped<br/>次ステップへ"]
    WHEN -- "INCONCLUSIVE<br/>(default stop)" --> RINC
    WHEN -- "PASS / なし" --> KIND{"ステップ種別"}
    KIND -- "checkpoint" --> ASRT["チェックポイント判定"]
    KIND -- "stop" --> RSTOP
    KIND -- "branch" --> JUMP["前方ステップ / $done / $stop へ遷移"]
    KIND -- "human" --> RHUM(["status: needs_human"])
    KIND -- "操作 (click等)" --> ACT["実行（1回のみ・再試行なし）"] --> POSTSTOP{"最終/直後<br/>グローバル stop_if"}
    POSTSTOP -- "PASS" --> RSTOP
    POSTSTOP -- "続行" --> NEXT["next または次ステップへ"]
    ASRT -- "PASS" --> NEXT
    ASRT -- "NG: stop / warn の終了時" --> RFAIL(["status: check_failed"])
    ASRT -- "NG: stop で判定不能" --> RINC
    ASRT -- "NG: continue_work" --> JEV
    ASRT -- "NG: human" --> RHUM
    PB -- "いいえ / プローズ" --> JEV["Layer 2 Jev → Arbiter"]
    JEV -- "DONE" --> GATE["最後のチェックポイント"]
    GATE -- "PASS" --> RDONE(["status: done"])
    GATE -- "NG: stop" --> RFAIL
    GATE -- "NG: continue_work（2回まで）" --> JEV
    GATE -- "NG: human" --> RHUM
    classDef term fill:#ffe0b2,stroke:#e65100,color:#000
    classDef logic fill:#eceff1,stroke:#607d8b,color:#000
    classDef jev fill:#cfe2ff,stroke:#1f6feb,color:#000
    class RSTOP,RINC,RHUM,RFAIL,RDONE term
    class OBS,STOP,FP,PB,WHEN,SKIP,KIND,ASRT,JUMP,ACT,POSTSTOP,NEXT,GATE logic
    class JEV jev
```

### 細部ルール

- **`stop_if` の AND / OR 規約**:
  - `stop_if` 配列の**要素間は常に OR**、各ルールの `when` 内は**常に AND**。
  - 文字列略記 `"text:在庫切れ"` は `{ when: ["text:在庫切れ"], reason: "stop_if matched: text:在庫切れ" }` に正規化する。
- **`stop_if` とチェックポイント NG の優先順**:
  - 操作後にグローバル `stop_if` を先に評価し、該当すれば「想定内の中断（`stopped`）」として返す。該当せずチェックポイントが NG の場合のみ「想定外の失敗（`check_failed`）」とする。
- **新規タブ発生時の評価対象**:
  - 操作直後に新規タブが開いた場合、Layer 3a の `new_tab_switch` で新規タブへ切り替えて再観測したページに対して `stop_if` と後続の `checkpoint` を評価する（元タブの古い画面で誤失敗させない）。
- **分岐の DAG 制約（ループ禁止）**:
  - `then_goto` / `else_goto` / `next` の遷移先は**現在より後ろのステップ `id`**、または予約終端 **`"$done"`**（残ステップを飛ばし最終検証へ）・**`"$stop"`**（即 `stopped`）のみ許可する。
  - 常に前方へしか進まないため、停止性が構造的に保証される。
- **人間ステップ（`actor = "human"`）の拡張**:
  - `when` が `FAIL` なら `[person]` ステップをスキップできる（例: ログイン済みプロファイルでのログイン省略）。
  - 人の操作の結果を確かめるときは、直後に `on_fail = "human"` の `checkpoint` を置く。
- **アドホック途中チェック（`browser_do` の `phases`）**:
  - `phases: [{ goal, checkpoints?, stop_if?, wait_ms? }, ...]` を渡すと、1回の `browser_do` 呼び出し内でフェーズ単位に順次実行する。
  - 各フェーズ完了時にそのフェーズの `checkpoints` を判定し、`PASS` なら次フェーズへ遷移する。NG が `stop` なら後続フェーズの操作を一切実行せず終了する。
  - 内部的には Playbook ランナーと同じ `plan.steps` 機構で駆動する。
- **セッション状態の永続化と変更操作の二重実行防止**:
  - `needs_human` や `stopped` で一旦返却し次ターンで再開する場合に備え、`step_traces`・評価済み `checkItems`・`downloads`・`phases` 進行状態・`awaiting_stop_cursor`・`attempt_started_ts` を `session.State` に永続化し、再開後の最終返却および回帰記録から前半の結果が欠落しないようにする。
  - 操作ステップは**アクション実行完了時点で実行済みとして記録**する。`check_failed` の後に同じセッションへ `browser_do(session)` を送ると、`checkpoint` のステップから判定し直し、注文ボタン等は二度押しされない（やり直しは明示的な `restart: true` のみ）。

---

## ステータス・出力・`workflow` vs `e2e`

### ステータス体系（`DoStatus` / `AgentOutcomeCode`）

| `DoStatus` | `AgentOutcomeCode` | 意味 | `close: true` 自動終了 | E2E 分類 | 定型作業分類 |
| --- | --- | --- | --- | --- | --- |
| `done` | `GOAL_REPORTED` | 完了かつ全チェックポイント `PASS` | する | **OK** | 完了 |
| `stopped` | `STOP_CONDITION` | `stop_if` / `action="stop"` で意図停止 | しない | 中断 | **想定内停止** |
| `check_failed` | `CHECK_FAILED` | チェックポイントが `FAIL` | しない | **NG（不具合）** | 検証失敗 |
| `check_inconclusive` | `CHECK_INCONCLUSIVE` | チェックポイント・ガード・分岐が `INCONCLUSIVE` | しない | **未判定（pending）** | 要確認 |
| `needs_human` | `NEEDS_HUMAN` | `[person]`・ログイン・CAPTCHA | しない | 人の操作待ち | 人の操作待ち |
| `uncertain` | `UNCERTAIN` | 変更操作結果が不確か（再試行厳禁） | しない | 不確定中断 | 不確定中断 |
| `stuck` / `blocked` / `budget` / `jev_failed` | 既存 | 到達・操作自体の実行エラー | しない | **実行エラー** | 実行エラー |

### `DoResult` の拡張（アドホック・Playbook 共通）

- `checks?: CheckItemResult[]` — アドホック実行でも返却。各項目に `step_id?`, `step_index?`, `phase_index?`, `deterministic?: boolean`, `model?` を付与可能。
- `verified?: boolean | null` — 全件 `PASS` なら `true`、1件でも `FAIL` なら `false`、`FAIL` なしで `INCONCLUSIVE` ありなら `null`。
- `stopped_by?: { source: "stop_if" | "step_stop"; rule_id?: string; step_id?: string; step_index?: number; reason: string; matched: CheckItemResult[] }`
- `downloads?: Downloaded[]` — この呼び出し中（およびセッション内）に完了したダウンロード一覧を直接返却（`execute.ts` が `takeDownloads()` を消費した後もセッション側に保持する）。
- `step_traces` の `mode`: `"fast_path" | "jev_fallback" | "human" | "checkpoint" | "branch" | "stop" | "skipped" | "failed"`（必要に応じ `branch_to`, `checks` を保持）。
- `stats`: 既存項目に加え `checkpoint_steps`, `branch_steps`, `skipped_steps` を計上。

### `workflow` と `e2e` の挙動差

| 項目 | `kind = "workflow"` | `kind = "e2e"` |
| --- | --- | --- |
| 構造化ターゲット不一致時の `fallback` 既定 | `"jev"`（Layer 2 自己修復） | **`"none"`**（即停止。自己修復が必要なら `fallback = "jev"` を明示） |
| 途中の `checkpoint` | `on_fail` に従う | `on_fail` に従う（`continue_work` 不可）＋ 回帰記録対象 |
| 最後の `checkpoint` の既定 `on_fail` | 構造化は `stop`、プローズ主体は `continue_work` | `stop` |
| 回帰記録キー（`playbooks-state/`） | 最後の `checkpoint` がある場合に記録 | 最後の条件は `<expect>`、途中は `step:<id\|#n>:<expect>`（途中の `checkpoint` には `id` 付与を推奨） |
| 非決定論チェック（`aux:` / `aux-visual:`）の回帰扱い | — | `CheckItemResult.deterministic = false` として決定論チェックと分離記録し、LLM 揺らぎによる擬似 `REGRESSION` を防ぐ（決定論項目のみで `REGRESSION` を確定し、非決定論の `FAIL` は `status: "check_failed"`・`verified: false` として明示） |
| 途中停止・失敗時の回帰記録 | — | 評価済み項目のみ判定・更新し、未到達の下流チェックの過去履歴は上書きしない |

### `run_batch` の集計拡張

- `PlaybookBatchSummary` で `passed`, `stopped`, `check_failed`, `check_inconclusive`, `exec_failed`, `uncertain`, `needs_human`, `regressions` を分離集計する（後方互換の `failed` は `check_failed + exec_failed` 相当または移行方針を統一）。
- `stop_on_stopped?: boolean`（既定 `false`）を追加し、定型作業バッチで1件だけ `stopped` になっても残りの項目を継続できるようにする。

---

## スキーマ仕様（MCP & Playbook TOML）

### MCP ツール引数の追加・整理

- **`browser_do`**:
  - `checkpoints?: { expect: string[]; on_fail?: "stop" \| "continue_work" \| "human" \| "warn"; reason?: string }[]`（最後の条件）
  - `stop_if?: StopRuleInput[]`（毎観測の停止ガード）
  - `phases?: { id?: string; goal: string; checkpoints?: CheckpointInput[]; stop_if?: StopRuleInput[]; wait_ms?: number }[]`（1コール多段階チェック）
  - `resume_stop?: boolean`（`action="stop"` 停止後に次ステップへ進む再開指定）
- **`browser_verify`**:
  - `expect?: string[]`（判定する条件）
  - `aux?: string` / `aux_vision?: string`（`aux:` / `aux-visual:` 検証用）
  - 統一チェッカの自動全文観測（`not_visible` 時1回）を適用し、`read_whole` は明示強制用の任意オプションへ縮小
  - スキーマ説明の `no_text:` 誤記を `no-text:` へ修正し、`visual:` は真偽値判定専用（一覧抽出やページ読取の代用不可）と明記
  - `count:` の CSS セレクタ誤入力を構文エラーで拒否（既知 ARIA role のみ許可）
- **`browser_playbook`**:
  - MCP からブロッキング実行の `action: "record"` を廃止し、`record_start` / `record_stop` へ一本化（呼び出し時は移行案内エラーを返す）
  - `action: "delete"`（新規）を追加（Playbook / Site Profile の削除）
  - 42 個の平坦プロパティを整理：`save` 時の本体定義をネストした `spec` オブジェクトへ集約し、重複・紛らわしい引数名（`kind` / `playbook_kind`、`id` / `playbook` / `site`、`url` / `start_url` / `base_url`）を統一してツール定義トークンを圧縮
  - `save`（`spec` 内）に `fallback`, `wait_ms`, `stop_if` および拡張 `steps` フィールドを追加
  - `run_batch` に `stop_on_stopped` を追加
- **`browser_session`**:
  - `action: "diagnostics"`（新規）を追加：`what: "console" | "network"`、`filter?: string` を受け取り、ローカル開発デバッグ用のコンソール／ネットワーク生ログをオンデマンドで返す（読み取り専用）
  - `action: "close"` の `status` に `"stopped"`・`"failed"` を追加（`done | stopped | failed | blocked | budget | error | abandoned`）し、新 `DoStatus` とログ集計を整合させる
- **`browser_inspect`（廃止）**:
  - MCP ツール一覧から削除し、4ツール構成（`browser_do` / `browser_verify` / `browser_playbook` / `browser_session`）へ集約する。

### Playbook TOML 例

#### 定型作業（`workflow`: 停止＋分岐＋人間スキップ＋数値比較）

```toml
id = "shop/order"
title = "Order item {sku}"
kind = "workflow"
start_url = "https://shop.example.com/items/{sku}"

[[stop_if]]
id = "out_of_stock"
when = ["text:在庫切れ"]
reason = "対象商品が在庫切れ"

[[steps]]
id = "cookie"
what = "Cookie バナーが出ていれば閉じる"
when = ["exists:同意する"]
on_inconclusive = "skip"
action = "click"
target = "同意する"

[[steps]]
id = "login"
what = "ログインする"
actor = "human"
when = ["exists:ログイン"]

[[steps]]
what = "ログインできたことを確認"
action = "checkpoint"
expect = ["not:exists:ログイン"]
on_fail = "human"

[[steps]]
id = "route_member"
what = "会員価格の有無で分岐"
action = "branch"
when = ["text:会員価格"]
then_goto = "member_buy"
else_goto = "guest_buy"

[[steps]]
id = "member_buy"
what = "会員購入をクリック"
action = "click"
target = "会員購入"
next = "price_guard"

[[steps]]
id = "guest_buy"
what = "ゲスト購入をクリック"
action = "click"
target = "ゲスト購入"

[[steps]]
id = "price_guard"
what = "合計が上限超えまたは送料有料なら停止"
action = "stop"
when = ["number:合計>{max_price}"]
reason = "上限金額を超えたため中断"

[[steps]]
id = "confirm"
what = "注文を確定"
action = "click"
target = "注文確定"

[[steps]]
what = "注文が完了したことを確認"
action = "checkpoint"
expect = ["text:ご注文ありがとうございます", "url-contains:/complete", "not:text:エラー"]
```

#### E2E テスト（`e2e`: 途中の確認＋視覚＋補助 LLM）

```toml
id = "shop/e2e-cart"
title = "Cart E2E"
kind = "e2e"
fallback = "none"
wait_ms = 2000
start_url = "https://shop.example.com/items/{sku}"
[[steps]]
id = "check_initial"
what = "初期表示の価格とボタン活性を検証"
action = "checkpoint"
expect = ["number:価格={expected_price}", "enabled:カートに入れる=true"]

[[steps]]
id = "add"
what = "カートに入れる"
action = "click"
target = "カートに入れる"

[[steps]]
id = "check_added"
what = "カートに追加できたことを確認"
action = "checkpoint"
expect = [
  "text:カートに追加しました",
  "visual:カートアイコンに1のバッジが表示されている",
  "aux:小計が商品単価と一致している",
]

[[steps]]
what = "カートの状態を確認"
action = "checkpoint"
expect = ["url-contains:/cart", "count:listitem>=1", "not:text:エラー", "console-errors=0", "no-network-error"]
```

### 静的バリデーション・シリアライズ・再承認規則（`save` / `approve` / 読込時）

1. 全条件式（`expect` / `stop_if` / `when`）の構文検証（`{param}` はプレースホルダとして許容し、種別・演算子・二重否定・二重 `in:`・`count:` の CSS セレクタ誤入力を検証）。
2. グローバル `stop_if` 内の `visual:` / `aux:` / `aux-visual:` を拒否。
3. ステップ `id` の重複、`$` 始まりの予約名を拒否。
4. `then_goto` / `else_goto` / `next` が存在するステップ `id` かつ `index(target) > index(current)`（または `"$done"` / `"$stop"`）であることを検証。
5. `action = "checkpoint"` は `expect` 必須（トップレベル `checks`、ステップ `checks`、`action = "assert"` は拒否）、`action = "branch"` は `when` と `then_goto`（または `else_goto`）必須、`phases` と `playbook` の同時指定は拒否。
6. **承認（`approve`）の条件**: Playbook の末尾に `checkpoint` ステップが必要。`workflow` は、`no_checkpoint_reason`（完了を確かめられない理由）があれば、なしで承認できる。`e2e` は例外なし。最後の条件を持たない Playbook の実行が `done` のときは、`DoResult.unconfirmed`（`run_batch` は項目ごと）に完了は未確認と理由を示し、ページ本文を省かない。`browser_do` で `checkpoints` を渡して判定したときは示さない。
7. **TOML シリアライズ順**: `serializePlaybook` はトップレベルキー（`fallback`, `wait_ms` 等）を必ず `[params]`・`[[stop_if]]`・`[[steps]]`・`[output]` より前に出力する。
8. **`digest` と再承認**: 新フィールド（`stop_if`・`when`・`on_inconclusive`・`then_goto`・`else_goto`・`next`・`fallback`・`wait_ms`・`reason`）をすべて `pb.digest` の計算対象に含め、既存 `approved` Playbook を `save` で更新した場合は必ず `draft` に戻し再承認を必須とする。

---

## `browser_inspect` 廃止と 4 ツール化の設計

### 廃止の根拠（ログ実測と責務整理）

- v2.4/v3 以降の実行ログ（912 ファイル、`browser_do` 2,505 回）では `browser_inspect` の呼び出しは 30 回（1.2%）のみで、そのうち **20 回（67%）が `browser_read` 廃止後の誤呼び出し**（`what` 欠落 18 回、`what: "read"` 1 回、`what: "page"` 1 回）だった。
- 有効呼び出しは `network` の 10 回のみで、`tabs`・`console`・`downloads` はいずれも 0 回だった。
- それ以前のログ（〜2026-12-24）では `tabs:new` による大量新規タブ巡回（1タスク最大 49 回）の暴走経路になっており、`downloads` は `execute.ts` が毎操作後に `takeDownloads()` を空にするため構造上ほぼ空を返していた。

### 各機能の移行先

| 旧 `browser_inspect` の機能 | 移行先 | 理由 |
| --- | --- | --- |
| `console` / `network` の合否判定 | 統一条件式（`console-errors=0`・`no-network-error`・`network:<substr>=<status>`） | `browser_do` / `browser_verify` / Playbook 内で 1 コール完結させる |
| `console` / `network` のデバッグ生ログ参照 | `browser_session(action: "diagnostics", what: "console" \| "network", filter?)` | 開発中アプリの原因調査に限定し、「ページ本文を読むツール」との誤認をなくす |
| `downloads` | `DoResult.downloads` ＋ 条件式 `downloaded:<substr>` | `execute.ts` での取得結果をセッションに保持し、別ツール呼び出しを不要にする |
| `tabs`（`list` / `switch` / `new` / `close`） | 廃止（Layer 3a `new_tab_switch` ＋ Layer 2 `TAB_n` に一本化） | 直近実測 0 回であり、手動 `tabs:new` 暴走を防ぐ |

### 後方互換ガード

- `dispatchMcpTool` で `browser_inspect` が呼ばれた場合は、`browser_read`（v2.4 廃止）と同様に明確な移行案内付きの `CliExit` エラーを返す（条件式・`DoResult.downloads`・`browser_session(action: "diagnostics")` へ誘導）。
- `browser_playbook(action: "record")` が MCP から呼ばれた場合も `record_start` / `record_stop` への移行案内エラーを返す。
- テスト（`tests/mcp-server.test.ts`・`tests/browser/browsers-daemon.test.ts`）および日英リファレンス・移行ガイドを合わせて更新する。

### 残り3ツールの実害修正と整理

| ツール | 確認された課題 | 仕様上の改善 |
| --- | --- | --- |
| `browser_verify` | `count:` に CSS セレクタを渡すと一致 0 件で `=0` が偽 `PASS` になる。`no_text:` 誤記。`browser_read` 代用として `visual:` に一覧列挙を投げる誤用。`read_whole` 未指定による再試行 | `count:` で ARIA role 検証（CSS セレクタ拒否）、`no-text:` 修正、`visual:` の真偽値専用明記、自動全文観測の共通適用、`aux` / `aux_vision` 対応 |
| `browser_playbook` | ブロッキング `record` による MCP タイムアウト地雷。42 個の平坦引数によるトークン浪費と命名重複（`kind`/`playbook_kind`、`id`/`playbook`/`site`、`url`/`start_url`/`base_url`）。`delete` 欠如 | MCP から `record` 削除、`save` の `spec` ネスト化と引数名統一、`action: "delete"` 追加 |
| `browser_session` | `close` の `status` に `stopped` / `failed` がなく新ステータスと不整合。正常終了でも `browser_do(close: true)` を使わず `close` に別ターン消費 | `close.status` へ `stopped` / `failed` 追加、`action: "diagnostics"` 追加、`SERVER_INSTRUCTIONS` で単発・最終時の `browser_do(close: true)` を明確に推奨 |

---

## 指示 → 蒸留 → Playbook 化のライフサイクル

1. **実行時の履歴記録**:
   - `state.history` および JSONL ログに、ブラウザ操作に加えて チェックポイントの判定・`stop_if` 発火を時系列で記録する。
2. **蒸留（`from_session` / `from_log`）**:
   - 通った途中の `checkpoint` は `checkpoint` ステップとして残す。`browser_verify` の結果は条件に変えない。
   - 通った最後の条件は、Playbook 末尾の `checkpoint` ステップにする。
   - セッションの `stop_if` を Playbook の `stop_if` へ引き継ぐ。
   - `from_log` は、ホストが途中で `url` を渡して開いたページを `goto` ステップにする。クエリの値はログに残らないので、クエリ付きの URL は `goto` にせず `warnings` に出す。`read_only` の実行で `allow_controls` により押したボタンは、`read_only` の Playbook では拒否されるため `warnings` に出す。
   - 1回の実行ログには通らなかった経路がないため、分岐（`when` / `branch`）は `draft` 編集時にホストが追加し、ユーザーが確認して `approve` する。
3. **ホスト誘導**:
   - `SERVER_INSTRUCTIONS`・`MCP_TOOLS` 説明・`skills/wiz-browser-site` に「自然文の確認・停止・分岐を `goal` に埋め込まず構造化パラメータ／Playbook に落とす」「単発・最終操作は `browser_do(close: true)` で1ターン完結する」「`browser_verify` をページ読取や一覧抽出に使わない」運用指針を反映する。

---

## 実装フェーズ案

1. **Phase 1（基盤と不具合修正）**: 統一チェック評価器（ステップ内 `visual:` 修正、`count:` CSS セレクタ拒否、`no_text:` 誤記修正、自動全文観測、`in:<region>|` 対応）、ステップ失敗時の再実行禁止、新ステータス（`check_failed` / `check_inconclusive` / `stopped`）と `browser_session(close.status)` 整合、`DoResult` の `checks`（判定結果） / `verified` / `downloads` 共通返却、新規タブ切替後の評価順統一。
2. **Phase 2（条件式拡張とツール整理）**: `not:`、`url-contains:`、`title-contains:`、`field-contains:`、`exists:`、`enabled:`、`count:` 比較演算子、`number:`、テレメトリ／ダウンロード条件式（`console-errors`・`no-network-error`・`network:`・`downloaded:`）、`wait_ms`、`aux:` / `aux-visual:`（`AGENTS.md` 更新含む）、`browser_inspect` 廃止＋`browser_session(action: "diagnostics")` 移行、`browser_playbook` の `record` 削除・`delete` 追加・スキーマ圧縮。
3. **Phase 3（停止条件・途中チェック・蒸留）**: `stop_if`（グローバル）、`action = "checkpoint"` / `action = "stop"`、`browser_do(checkpoints, phases)`、セッション履歴への検証記録と `from_session` / `from_log` 引き継ぎ。
4. **Phase 4（分岐・E2E 強化・バッチ・誘導更新）**: `when` / `action = "branch"` / `next`（DAG 検証）、`e2e` の `fallback` とステップ単位＋`deterministic` 分離回帰記録、`run_batch` の分離集計、日英リファレンス・移行ガイド・`skills/wiz-browser-site`・`SERVER_INSTRUCTIONS` 更新。

---

## 検討事項・未決項目

### 確定済みの設計判断（本版へ反映済み）

- `browser_inspect` を廃止して 4 ツール化し、合否判定は統一条件式（`console-errors` / `no-network-error` / `network:` / `downloaded:`）、ダウンロード一覧は `DoResult.downloads`、デバッグ生ログ参照は `browser_session(action: "diagnostics")` へ移行し、`tabs` 操作は廃止する。
- テレメトリ条件式はステップ内「ステップ開始以降」／最後の条件は「現在 attempt 開始以降」の時間スコープとし、`network:` は最新一致、`no-network-error` は既定で現在オリジン（＋`allowed_domains`）・`/favicon.ico` 404 除外（全件は `network-errors-all`）とする。
- 残り3ツールの実害・肥大化を同時に修正する（`browser_verify` の `count:` CSS セレクタ拒否・`no-text:` 修正・自動全文観測、`browser_playbook` の `record` 削除・`spec` ネスト化による引数整理・`delete` 追加、`browser_session` の `close.status` 拡張と `close: true` 誘導強化）。
- 領域スコープ付きチェックは文字列統一書式 `in:<region>|<predicate>` を採用する。
- セッション再開時の途中状態永続化（`step_traces`・`checkItems`・`downloads`・`phases`・`awaiting_stop_cursor`・`attempt_started_ts`）と、post-check 失敗済みステップの再実行拒否（二重実行防止）を必須仕様とする。
- 0-Jev 制御ステップは `Budget` を消費せず、`wait_ms` は `AbortSignal` / `MAX_WALL_MS` 監視とテスト用時間注入に対応する。
- Playbook の新フィールドはすべて `pb.digest` に含め、`approved` 上書き時は必ず `draft` に戻して再承認を必須とする。
- ステップ間の動的値引き継ぎ（`capture`）は v1 では対象外とし、`aux:` またはホスト分割で代替する。
- 非決定論チェック（`aux:` / `aux-visual:`）は `deterministic: false` で決定論チェックと分離し、E2E 回帰の擬似発火を防ぐ。
- 操作で新規タブが開いた場合は `new_tab_switch` 適用後の新タブに対して `stop_if` を評価する。
- `SERVER_INSTRUCTIONS`・`MCP_TOOLS` 説明・`skills/wiz-browser-site` の改定を実装とセットの必須スコープに含める。

### 最終確認待ち（本文は推奨案で記載済み）

| # | 論点 | 本文採用の推奨案 | 代替案 |
| --- | --- | --- | --- |
| 1 | `kind = "e2e"` の `fallback` 既定値 | `"none"`（ターゲット不一致を即検出し、必要時のみ `fallback = "jev"`） | `"jev"`（現行互換） |
| 2 | 分岐 `when` が `INCONCLUSIVE` の既定動作 | `"stop"`（安全側で `check_inconclusive` 停止、任意で `on_inconclusive = "skip"`） | `"skip"`（観測不能なら偽扱い） |
| 3 | アドホック 1コール途中チェック `phases` | 仕様に含める（Playbook ランナーと内部統一） | 含めず分割呼び出し＋Playbook に絞る |
