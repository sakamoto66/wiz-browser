# 全体の設計

日本語 | [文書の案内](../README.md)

## 目的と範囲

wiz-browser は、コーディングエージェント（ホスト）と Jev が役割を分けてブラウザを操作するための MCP サーバーである。この文書は、3層の役割分担、プロセス境界、データの流れ、どの変更でも守る原則を扱う。個別の仕組みは次の設計書に書く。

| 設計書 | 内容 |
| --- | --- |
| [計画と実行ループ](planning.md) | Layer 1〜3 の処理順、知覚・調停・決定論走査、停止条件 |
| [学習](learning.md) | facts、Playbook、Site Memory、承認、共有 |
| [ブラウザの定義と接続](browsers.md) | `browsers.json`、起動、CDP 接続、移動先の制限 |
| [セッションの終了](session-lifecycle.md) | 閉じる順序、異常時の後始末、HAR |

使い方と引数は [リファレンス](../reference/tools.ja.md) が正で、ここには重ねて書かない。

## 設計（今の実装）

### 3層と役割分担

`browser_do` は 1 回の呼び出しで即座に 3 層ループ（`src/agent/loop.ts`）を実行する。

| 層 | モジュール | 決めること |
| --- | --- | --- |
| **Layer 1（決定論 Pre-Facts・状態記憶）** | `src/agent/facts/`、`state.ts`、`blur-verify.ts` | DOM 事実抽出（`StepFacts`：数値目標、日付書式、スクロール領域、未送信検索、ダイアログ、ログイン障壁等）、前後差分（`LastActionDiff`）、9 ゾーン分類と候補絞り込み（上限 34）、状態スコープ失敗記憶、入力後の `blur` 検証 |
| **Layer 2（Jev 知覚・Vision）** | `src/policies/perception.ts`、`jev.ts`、`agent/vision-fallback.ts` | 1 回の並列質問による `goal_done`（`noul`）・`has_blocker`（`noul`）・候補別 `score`（0〜4）・条件付き `dest_<key>` / `fill_value` / `upload_file`、候補数 > 34 時の 2 段階ゾーンルーティング（`scoreZones`）、DOM 不可視時のオンデマンド Vision（`locateBox`） |
| **Layer 3（0-Jev 決定論実行・調停）** | `src/agent/fast-path.ts`、`arbiter.ts`、`action-risk.ts`、`value-guard.ts`、`done-gate.ts`、`scans/auto-scan.ts`、`scans/paginated-section.ts` | Fast-Path（明示停止条件、サインイン停止、新規タブ切替、画面外一致ジャンプ、disabled submit 用スクロール）、一覧/レビュー/注文履歴の 0-Jev 走査、Arbiter（階層別スコア下限・各種ペナルティ/加点・やわらかい外部リンク境界）、Commit Gate（`commit_check`）・Form-Readiness 直接ピボット・統一完了ゲート（`done-gate.ts`） |

| 担当 | 決めること | 決めないこと |
| --- | --- | --- |
| ユーザー | 頼む作業、ログイン、実サービスの変更の許可、学習データの承認 | — |
| ホスト（Claude Code、Codex 等） | GOAL、入力値、完了条件（`checkpoints`）、停止時の介入（`values` / `note` / `human_done`）、最終判断 | 画面ごとの操作 |
| Jev（TypeSafe） | 並列 `score` / `noul` による次操作の評価、入力値の番号選択、視覚フォールバックの座標枠 | セレクタ、自由入力文、完了の確定 |
| コード（Layer 1 / 3 / 実行器） | 事前事実抽出、決定論走査、調停、ガード、鮮度確認、実行、記録 | 曖昧な自然言語の意味解釈 |

### プロセス

```mermaid
flowchart LR
    HOST["ホスト<br/>コーディングエージェント"] <-->|"MCP（stdio）"| SRV["MCP サーバー<br/>src/mcp/server.ts"]
    SRV <-->|"IPC"| WRK["セッション用プロセス<br/>src/mcp/worker.ts"]
    WRK <-->|"CDP（Playwright）"| BR["ブラウザ<br/>内蔵 / local / remote"]
    WRK -->|"Layer 2: 並列 score/noul・Vision"| JEV["Jev API"]
    WRK <--> FS[("~/.wiz-browser/ と<br/>プロジェクトの .wiz-browser/")]
    classDef jev fill:#cfe2ff,stroke:#1f6feb,color:#000
    classDef host fill:#ffe0b2,stroke:#e65100,color:#000
    classDef browser fill:#fff9c4,stroke:#f9a825,color:#000
    classDef logic fill:#eceff1,stroke:#607d8b,color:#000
    class HOST host
    class JEV jev
    class BR browser
    class SRV,WRK logic
```

- サーバー（`src/mcp/server.ts`）はツール一覧を返し、呼び出しをセッション用プロセス（`src/mcp/worker.ts`）へ渡す。ブラウザへの接続や `playwright-core` への依存を持たない。
- セッション用プロセスは 1 つで、開いているすべてのセッションの接続を持つ。
- セッション用プロセスが落ちると、サーバーは保存済みの状態からブラウザを止め、状態を消し、呼び出しにエラーを返す。サーバー自体は動き続ける。
- 研究用の MCP サーバー（`research/`）は、同じ仕組みに `verify()` などのフックを足したもので、npm 配布物には入らない。

### コードの構成

| 場所 | 責務 |
| --- | --- |
| `src/core/` | 共有型（`types.ts`、`types-v3.ts`）、JSONL メトリクス記録、ホスト照合、定数（他層へ依存しない） |
| `src/mcp/` | MCP サーバー、ツール定義（`schemas.ts`、`tools.ts`）、セッション用プロセス（`worker.ts`） |
| `src/commands/` | CLI（`mcp`、`doctor`）と依存注入コンテキスト（`context.ts`） |
| `src/service/` | ツールごとの処理（`do*.ts`、`verify.ts`、`inspect.ts`、`playbook.ts`、`session*.ts`）、自動ページ/表抽出（`do-extract.ts`）、知識注入 |
| `src/agent/` | 3 層ループ（`loop.ts`、`loop-context.ts`、`loop-observe.ts`、`loop-judge.ts`、`loop-act.ts`、`attempt.ts`、`execute.ts`、`scans.ts`）、Layer 1（`facts/`、`state.ts`、`blur-verify.ts`）、Layer 3（`fast-path.ts`、`arbiter.ts`、`arbiter-score.ts`、`playbook-runner.ts`、`playbook-actions.ts`、`playbook-when.ts`、`auto-drilldown.ts`、`auto-visual.ts`）、ガード・Vision・回復、既定オフの補助 LLM（`aux-config.ts`、`aux-protocols.ts`、`aux-client.ts`、`aux-luna.ts`、`aux-drilldown.ts`、`aux-visual.ts`） |
| `src/policies/` | Jev 並列知覚（`perception.ts`、`jev.ts`、`jev-fit.ts`、`jev-client.ts`）、読み取り/詳細巡回/辞退の質問定義 |
| `src/scans/` | 0-Jev 一覧走査（`auto-scan.ts`）、ページネーション付きセクション走査（`paginated-section.ts`）、一覧→詳細巡回（`drilldown*.ts`） |
| `src/browser/`、`src/engines/`、`src/ipc/` | 観測と操作、ブラウザの起動と接続、CDP の中継 |
| `src/check/`、`src/extract/` | DOM 期待値判定、構造化読み取り |
| `src/storage/` | セッション、実行記録、Playbook、Site Memory、保存したログイン |

### 1回の作業の流れ

1. ホストが `browser_do` に `goal` と `url`（または `playbook`）、必要なら `values`・`checkpoints`・`close` を渡す。
2. セッションとページが開き、一致した承認済み Playbook / Site Profile の `facts` と `steps`（`notes`）を注入して、そのまま 3 層ループに入る。
3. ループは Layer 1 → Layer 3a（Fast-Path / 0-Jev 走査）→ Layer 2（Jev 並列知覚）→ Layer 3b（Arbiter）→ 実行・`blur` 検証を繰り返す。
4. 完了条件（`checkpoints` があれば判定後）または停止条件に達すると結果を返す。`close: true` かつ `done` なら即時にセッションを閉じる。停止したときは呼び出し元へ制御を返し、呼び出し元が `values` / `note` / `human_done` を補って再開する。

### 外へ送るデータ

- **Jev へ送るデータ**: `goal`、ホスト指示/ノート、承認済み `facts`、Layer 1 の `StepFacts`、候補一覧（最大 34 件）、画面本文の要約、操作履歴、ならびに視覚フォールバック・視覚質問/完了確認・`visual:` 検証時の表示範囲 JPEG。
- **オプトイン補助 LLM（`aux.json` / `WIZ_BROWSER_AUX` / `browser_do(aux)`）へ送るデータ**: 値生成・抽出・停滞診断・詳細巡回計画/解決用のテキスト（さらに `default_vision` / `WIZ_BROWSER_AUX_VISION` / `browser_do(aux_vision)` 有効時は `aux_visual_read` 用の表示範囲 JPEG）。`aux.json` の `${VAR}` 展開値は外部ログや状態に書かない。
- **送らないデータ**: `password` 欄（`role === "password"` またはラベル/プレースホルダーがパスワードを示す欄）の値は読まず、Jev に送らない。保存ログイン（Cookie / `StorageState`）や環境変数の展開値も外部へ送らない。

## 設計の判断

| 判断 | 理由 | 採らなかった案 |
| --- | --- | --- |
| 1 コール即実行の 3 層ループ | ホストとの往復を削減し、Layer 1/3 で決定論処理できる操作を Jev なしで完結させるため | 毎回の計画往復必須化と項目リスト手書き |
| 並列 `score`/`noul` 知覚＋2 段階ゾーンルーティング | 1 回の Jev 通信で完了判定・妨害判定・候補採点・危険操作リスク・入力値選択を同時に得られ、要素数が多いページも 34 候補へ絞れるため | 単一 `choice` 質問と候補全件の順次送信 |
| Jev には候補キーとホスト値の番号のみ選ばせる | 観測外の要素や未承認の文字列を実行させないため | セレクタや自由文字列を生成させる |
| wiz-browser は既定で LLM を持たない | 計画・回答組み立てはホストに任せ、サーバーは Jev と決定論コードだけで動く（`drilldown`・`visual`・`page_extract` も `browser_do` に内蔵）。`aux-*.ts`（`aux_value`・`aux_extract`・停滞時 `aux_replan`・`aux_drilldown`・`aux_visual_read`）は `aux.json`・環境変数（`WIZ_BROWSER_AUX` / `WIZ_BROWSER_AUX_VISION`）・実行時引数（`aux` / `aux_vision`）で明示設定したときだけのオプトインとし、重量 SDK を入れず `fetch` の 4 プロトコルアダプタで呼ぶ | 既定有効の補助 LLM や内蔵の代理ホスト、重量 AI SDK の同梱 |
| 変更操作を再試行しない | 二重の予約や送信を防ぐ。結果が不確かなら `uncertain` で止める | 失敗時の自動リトライ |
| `DONE` を成功の証拠にしない | モデル自身の申告だから。`checkpoints`（コード/`visual:`）、ホスト判断、研究の `verify()` で確かめる | `DONE` だけで成功とみなす |
| 接続を子プロセス（`worker.ts`）で持つ | ブラウザ用ライブラリの内部エラーがサーバーごと落とすのを防ぐ（[理由](browsers.md#設計の判断)） | サーバーが直接持つ |
| 使い捨てプロファイルが既定 | 普段のログインに触れない。ログインが要るときだけユーザーが選ぶ | 普段使いの Chrome に接続する |

視覚フォールバックだけは、要素キーの代わりに正規化座標の枠（`box`）を Jev から受け取る。コードが確信度を確かめ、その座標の DOM 要素を調べて `read_only` 検査を通してから実行する。

## 制限と未確認の点

- セッション用プロセスは 1 つなので、あるセッションでの異常終了が、ほかのセッションも終わらせる。
- ページ本文は信頼しないデータとして渡すが、外部モデルがページ内の文に影響されないことまでは保証しない。
