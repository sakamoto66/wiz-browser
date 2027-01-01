# wiz-browser の開発

[English](DEVELOPMENT.md) | 日本語

wiz-browser 自体に変更を加える人向けのガイドです。インストールと使い方は [README.ja.md](README.ja.md) と[利用ガイド](docs/guide/usage.ja.md)、こう作った理由は[設計書](docs/design/architecture.md)を参照してください。

wiz-browser は、npm で配布するコーディングエージェント向け MCP サーバーであると同時に、研究基盤でもあります。「人がサービスに慣れるように、使い方を覚えてから操作するほど成功する」という仮説を検証し、成功は独立検証（`verify()`）のみで判定し、失敗実行も除外しません。下の規則の多くは、コードの保守だけでなく実験の妥当性を守るためのものです。

## セットアップ

全員が必要な手順です。必要なもの: Node.js 24（パッケージ対応は 22 以上、CI は 24）、Google Chrome、git。

```bash
npm ci                         # .githooks/ の pre-commit フックも有効になる
npm run build && npm link      # wiz-browser コマンドをこの作業ツリーのビルドに向ける
wiz-browser doctor                 # Node・Chrome/WSL・TYPESAFE_API_KEY・環境を診断
```

以降は状況によります。

### ローカルの変更を MCP クライアントから試すとき

[README.ja.md](README.ja.md#クイックスタート) の `npx -y wiz-browser@latest mcp` は npm に公開済みの版を取得して実行するため、未公開のローカル変更は反映されません。`npm run build && npm link` のあと、使うエージェントの MCP 設定にリンク済みの `wiz-browser mcp` を登録します：

```bash
claude mcp add -s user wiz-browser -- wiz-browser mcp     # Claude Code
agy mcp add wiz-browser -- wiz-browser mcp               # Antigravity (`agy`)
codex mcp add wiz-browser -- wiz-browser mcp             # OpenAI Codex CLI
opencode mcp add --global wiz-browser -- wiz-browser mcp # OpenCode
pi mcp add wiz-browser -- wiz-browser mcp                # Pi
```

- **既存設定の切り替えとリポジトリ限定スコープ**: Claude Code は同名登録を上書きできないため、先に公開版を削除（`claude mcp remove -s user wiz-browser`）してからローカル版を追加します（公開版に戻すときも同様に削除して `npx -y wiz-browser@latest mcp` を登録し直します）。グローバル設定は公開版のまま残し、このリポジトリ内だけ開発版を使いたい場合は、プロジェクト限定スコープ（`claude mcp add -s local ...`、`--global` を外した `opencode mcp add ...`、`pi mcp add -l ...`）を使えます。
- **`src/` 変更の反映サイクル**: `wiz-browser mcp` は常駐プロセスのため、`src/` を変更したあとは `npm run build` を実行し、クライアント側で MCP を再接続（`/mcp`）または再起動してください（Node.js 24 なら起動先を `node /absolute/path/to/repo/src/bin.ts mcp` にすると `npm run build` を省けます）。
- `.agents/skills/` にあるのは研究・リファクタリング用のリポジトリ限定スキル（`.claude/skills/` からシンボリックリンク）で、一般ユーザー向けには配布しません。

### 任意: 実行ログをリポジトリ内に置く

設定しなければ `~/.wiz-browser` を使います。実行ログをリポジトリ内に残したいときは、`WIZ_BROWSER_HOME` にこのリポジトリの絶対パスを、シェル（`export WIZ_BROWSER_HOME=/absolute/path/to/this/repository`）か、Claude Code の `.claude/settings.local.json`（コミットしない）で設定します：

```json
{ "env": { "WIZ_BROWSER_HOME": "/absolute/path/to/this/repository" } }
```

この設定では、ユーザー側の Playbook も `~/.wiz-browser/playbooks/` ではなくリポジトリ内の `playbooks/`（git 管理外）から読まれます。

## リポジトリ構成

```text
src/                 MCP サーバー本体（`npm run build` で dist/ として配布）
  bin.ts             エントリポイント。CliExit / UsageError を終了コードに変換
  cli.ts             `mcp` と `doctor` の振り分け
  args.ts            宣言的なオプション／位置引数パーサとヘルプ生成
  output.ts          エージェント向けの画面・計画・操作履歴の整形
  record.ts          人の実演操作の録画
  agent/             Jev ループ（観測→選択→実行、Vision フォールバック `vision-fallback.ts`）。結果コードのみ返し、成功を主張しない。ループ（`loop.ts`）は `loop-observe.ts`, `loop-judge.ts`, `loop-act.ts` に分け、調停の採点規則は `arbiter-score.ts`、Playbook の手順は `playbook-runner.ts` と `playbook-when.ts`, `playbook-actions.ts`
  browser/           Playwright + CDP セッション（観測、操作、鮮度確認、DL、タブ `tabs.ts`、テレメトリ `telemetry.ts`、座標検査 `point.ts`、待機 `settle.ts`、起動接続 `open.ts`、ページの自己終了の通知 `page-close.ts`、`allowed_domains` の保護 `document-guards.ts`）
  check/             決定的な受け入れ照合（`browser_verify`）
  commands/          CLI の2つのコマンド（`mcp`・`doctor`）。`commands/index.ts` に登録
  core/              共通エラー、型、整形、原子的ファイル書込、JSONL メトリクス、ワークスペース解決、設定ファイルの検証（`shape.ts`）、Promise と中断の補助（`async.ts`）
  engines/           内蔵の Chrome 系と、`browsers.json`（`config.ts`）の `local` / `remote` ブラウザ
  extract/           決定的な DOM 抽出器（`table`, `list`, `link`, `fields`, `text`）と出力形式（`table`, `json`, `csv`, `markdown`）
  ipc/               `dedupe_targets` 用の CDP 中継（`cdp-relay.ts`）と WebSocket フレーム処理（`ws-frame.ts`）
  mcp/               stdio MCP サーバー（`server.ts`）、4 ツールのスキーマ（`schemas.ts`）、オンデマンドプロンプト（`prompts.ts`）、ディスパッチ・instructions（`tools.ts`）、ブラウザ接続を持つ子プロセス（`worker.ts`）、出力整形（`format.ts`）
  policies/          行動空間・モデル state（`base.ts`）、Jev クライアント（`jev*.ts`）、用途ごとの質問と回答の読み取り（`tasks/`、`vision.ts` 含む）、テスト用ダブル
  scans/             一覧全体のスキャン（`compare`, `collect`, `more`）、ドリルダウン（`drilldown.ts`、部品は `drilldown/`）
  service/           MCP ツールと研究用ランナーが呼ぶコア処理（`do.ts`, `do-entry.ts`, `do-session.ts`, `do-updates.ts`, `do-result.ts`, `read.ts`, `verify.ts`, `inspect.ts`, `playbook.ts`, `session.ts`, `runtime.ts`, `types.ts`, `types-ops.ts`）。`runtime.ts` は、セッション状態のモジュール `session-registry.ts`, `session-locks.ts`, `session-drivers.ts`, `session-ops.ts`, `session-artifacts.ts`, `session-use.ts` を再エクスポートする
  storage/           TOML Playbook とサイトプロファイル（`playbook.ts`、`playbook/` の再エクスポート: `files.ts`, `match.ts`, `write.ts`, `format.ts`, `steps.ts`, `serialize.ts`, `distill.ts` と `distill-record.ts` / `distill-run.ts`）、保存ログイン（`auth.ts`）、サイト記憶（`memory.ts`、正規化は `memory-shape.ts`）、セッション状態（`session.ts`, パスは `session-paths.ts`, 型は `state.ts`）
assets/              Chrome に注入するスクリプト（`snapshot/`, `extract.js`, `recorder.js`）と内蔵ブラウザの定義（`browsers.json`）
examples/playbooks/  コピーしてすぐ使えるスターター `draft` Playbook
.agents/             リポジトリ専用スキル（研究とリファクタリング。`.claude/skills/` からシンボリックリンク）
.wiz-browser/playbooks/  プロジェクト共有 Playbook
research/            研究専用エントリポイント（`wiz-browser.ts`, `tasks.ts`, `batch.ts`, `batches.ts`, `batch-sessions.ts`, `smoke.ts`, `progress.ts`, `webarena.ts`, `web.ts`, `session-reaper.ts`, `webarena/`, `batch/`, `sites/`）。配布外
tasks/               独立検証 `verify()` つき研究タスクとローカル HTML フィクスチャ。配布外
tests/               vitest 単体テスト（`tests/*.test.ts`）、ブラウザテスト（`tests/browser/`）、golden 基準出力（`tests/golden/`）、テストダブル（`tests/jev.ts`）
scripts/             CI・パッケージ検証・リリースのスクリプト（`check-package.ts`, `coverage-summary.ts`, `release.ts`）
docs/                文書の案内（`README.md`）
  guide/             利用者向け: 使い方、1.0 からの移行
  reference/         利用者向け: ツール、Playbook、ブラウザ、設定
  design/            今の仕組みと、その理由（日本語）
  research/          実験の動かし方（日本語）
```

## 実行の流れ

呼び出しをまたいで保つ状態（Chrome のデバッグ接続先、計画、操作履歴、試行回数、現在のタブ。`session` ごとに独立）はユーザーフォルダの `state/` に保存します。

1. 最初の `browser_do` がセッションを開きます。承認済みの Playbook とサイトプロファイルを照合し、`session.startChrome` でブラウザを起動し、ページを開きます。
2. 同じ呼び出しの中で、続けて `agent.runAgent`（`Browser.observe` → `Policy.choose` → `agent.execute` → `Browser.act`。要素が見つからなければ `VisionFallback`）を実行します。結果は1つの status を持つ短い JSON です。[status](docs/reference/tools.ja.md#ステータス) を参照してください。
3. 実行が途中で止まったら、ホストは `values`・`note`・`checkpoints`・`restart` を付けて `browser_do` をもう一度呼ぶか、ほかのツールを使い、`browser_session(action: "close")` で閉じます。`close: true` なら、`done` のときに自動で閉じます。
4. 閉じるときは、タスクの `verify()`（研究ラッパーだけ）、HAR の書き出し、サイト記憶の確定、`run_end` の記録、ブラウザの終了の順に行います。

ループの図は [planning.md](docs/design/planning.md)、終了の図は [session-lifecycle.md](docs/design/session-lifecycle.md) にあります。

終了コード（定数は `src/commands/context.ts`）: CLI が返すのは `0` 正常、`1` 失敗 / `CliExit`、`2` 引数エラーだけです。サーバーの内部と研究用ランナーだけが使うもの: `4` 変更結果不明（`UNCERTAIN`）、`5` 予算上限（`BUDGET`）、`6` チェック失敗 / 件数不一致、`7` 判定不能（`INCONCLUSIVE`）、`8` 部分抽出（`EXTRACT_PARTIAL`）。

## 破ってはいけない規則

[AGENTS.md](AGENTS.md) に基づきます。これらを弱める変更は採用しません。

**役割**

- GOAL と手順の計画、入力値、完了確認、計画の見直し、最終判断はホストエージェント、GOAL までの操作選択は Jev が担う。どちらか一方に集約する設計へ戻さない。
- 計画側は作業中のコーディングエージェント（Claude Code・Antigravity・Codex 等）が MCP 経由で担う。wiz-browser 自身のコードは、各社 SDK や `claude -p`・`codex exec`・`agy -p` を直接呼ばない。例外は研究検証だけで、`research/batch.ts` がホストエージェントを `acpx` 経由で起動してよく、`--remote claude-cloud` では `claude --cloud` も起動してよい（ホストの認証方式は AI ツール側に一任し、wiz-browser は制御・検査・記録しない）。配布する CLI・MCP サーバーは使わない。

**実行**

- モデルには観測済み要素の番号とホストエージェントが書いた入力値の番号だけを選ばせる。セレクタ、座標、コード、入力文を出力させない。
- ブラウザへの変更操作はリトライしない。結果が不確かなら `MutationUncertain` で停止し、計画の見直しもしない。再挑戦はホストエージェントが計画を見直して、回数上限つきで行う。
- 操作の直前に鮮度を確認する。入力はすべて `Browser.act` を経由する。
- ページ本文は信頼しないデータとして扱う。password 欄の値は読まない。
- 既定は使い捨てプロファイル。ログイン状態は wiz-browser 専用の保存プロファイル（`profile:NAME`）か所有者限定の保存ログイン（`auth`）でのみ扱い、普段使いの Chrome プロファイルには接続しない。資格情報は人が Chrome に直接入力する。
- Playbook とサイトプロファイルに秘密情報・個人情報を書かない（値は `params`）。`draft` は通常実行に使わず、承認（`approved`）はユーザーのみが行う。

**実験**

- 成功判定はタスクの `verify()` のみ。`DONE` / `status=done` は申告であり証拠ではない。
- 実験ごとに変える変数は 1 つ。失敗実行もログから除外しない。
- 検証に失敗した方式に合わせてタスクや検証を緩めない。

## 変更するとき

### コードスタイル

- TypeScript、ES modules、`strict`。import には `.ts` 拡張子を付け、`tsc` が `dist/` 用に書き換えます。
- `erasableSyntaxOnly`：enum・namespace・parameter properties は使いません（`tasks/` は Node の型ストリッピングで直接読むため同様）。
- Biome：インデント 2、行幅 120、import 整列。`biome-ignore` には理由を添えます。
- 各モジュールの先頭に責務を 1〜2 文のコメントで書き、コメントは「なぜ」を中心にします。

### 追加するとき

- **ツールの入力**: `src/service/` の型と `src/mcp/schemas.ts` のスキーマに追加し、`tests/`（実 Chrome が必要な場合は `tests/browser/`）でテストして、`docs/reference/tools.md` と `tools.ja.md` を更新する。利用ガイドは、使い方が変わるときだけ直す。
- **研究タスク**: `tasks/<name>.ts` を作り、`SITE`（サイトの名前。Playbook のフォルダ名にもなる）・`GOAL`・`startUrl(root)`・`{ success, evidence }` を返す `verify(browser)`・`SCRIPT`（`npm run smoke` 用）を export します。フィクスチャは `tasks/fixtures/` へ置き、Node 22.18+ の型ストリッピングで動く構文のみ使います。実行は `/wiz-browser-research NAME`（`.agents/skills/wiz-browser-research`、`.claude/skills/` へシンボリックリンク）。バッチのホストには `wiz-browser` MCP サーバーだけを接続し、タスクの GOAL と開始 URL を書いた普通の依頼を渡すので、測るのは標準の MCP 体験そのものです。`tasks/` と `research/` は npm 配布物に含めません。
- **研究の実行**: タスクの一括実行（`npm run batch`）、進捗の表示（`npm run progress`）、直近の batch の OK/NG（`npm run batches`）は研究を動かす人向けです。使い方は [研究ツール](docs/research/tools.md) にあります。
- **プロジェクトの Playbook・サイトプロファイル**: `.wiz-browser/playbooks/`（`<site>/_site.toml` または `<site>/<name>.toml`。スターター例は `examples/playbooks/`）に置きます。初期状態は `status = "draft"` とし、承認はユーザーのみが行います。
- **ポリシー（実験アーム）**: `src/core/types.ts` の `Policy` を実装し、`src/policies/base.ts` の `actionSpace`・`modelState`・`resolve` を再利用して全アームが同じ行動空間と state を見るようにします。

## チェック

```bash
npm run lint             # Biome（フォーマット＋リント）
npm run typecheck        # tsc --noEmit
npm run knip             # 未使用ファイル・export・依存関係の検出
npm run check            # 上の 3 つを一括実行
npm run test:unit        # vitest `unit` プロジェクト（`tests/*.test.ts`、Chrome なし）
npm run test:browser     # vitest `browser` プロジェクト（`tests/browser/**/*.test.ts`、実 Chrome 使用）
npm test                 # vitest（`unit` + `browser`、Linux Chrome 使用、有料 API 呼び出しなし）
npm run test:coverage    # coverage/index.html（`unit` と `browser` の合算。しきい値は下）
npm run build && npm run check:package   # npm 配布物の内容検証
npm run smoke -- --task hotel_filter     # モデルなしの SCRIPT スモーク実行
npm run verify:tasks     # 全タスクのモデルなしスモーク実行（`research/smoke.ts --all`）
```

- pre-commit フック（`.githooks/pre-commit`）では `npm run check` と `npm run test:unit` が走り、GitHub Actions（`check.yml`）と `release.yml` では `unit` と `browser` の両プロジェクト（`npm test` / `npm run test:coverage`）が必ず走ります。`--no-verify` で回避しないでください。
- カバレッジの合格ラインは `unit` と `browser` の合算で、`src/` の lines・statements・functions・branches とも 70%（`vitest.config.ts`）です。下回ると CI が失敗します。
- `research/` のカバレッジは同じ実行で測る補助レポートで、上の 70% には含めません。CI はジョブサマリーに別の表を書きます。テキストと HTML のレポートの合計は `src/` と `research/` を合わせた値です。
- CI は4つの `shard` ジョブでテストを分担し、`test` ジョブが `vitest --merge-reports` で結果とカバレッジを合算して合格ラインを判定します。分割中のジョブは `COVERAGE_SHARD` を設定し、判定しません。

CI がテストを省くとき（`check.yml` の `mode` ジョブが決めます）：

- ルートの `*.md` と `docs/` だけを変える PR は `unit` のみを実行します。
- `main` への push は、マージ後のツリーが PR の先頭と同じならテストを省きます。
- ワークフローを `paths` / `paths-ignore` で絞らないでください。`check` と `test` は必須チェックで、絞ると Pending のままになります。

## テスト

- `vitest.config.ts` はテストを 2 つのプロジェクトに分離しています（`unit`: ブラウザを起動しない `tests/*.test.ts`、`browser`: 実 Chrome を使う `tests/browser/**/*.test.ts`）。両方とも `extends: true` でルートの `setupFiles`・`pool`・`env`・タイムアウトを継承します。
- テストからの Jev 呼び出しは 3 層で構造的に遮断しています: (1) `vitest.config.ts` が `TYPESAFE_API_KEY`・`CLOUDFLARE_API_TOKEN`・`OPENAI_API_KEY` を `""` に固定、(2) `new JevPolicy()` が `VITEST` 下で明示的な `fetch` スタブなしの作成を `Agent` 生成・`undiciFetch` 到達前に拒否、(3) `tests/setup.ts` がモジュール読み込み時および `beforeEach` / `afterEach` で `deps.policy` を例外送出関数に差し替え（あわせて各テストへ専用の `WIZ_BROWSER_HOME` と `WIZ_BROWSER_ENGINE=chrome` を設定）。
- `tests/jev.ts` は `ScriptedJev` と `isolate()` を提供します。`ScriptedJev.moves` に `[操作, 要素ラベル, 値ラベル]` を設定し、`ScriptedJev.plans` / `states` で Jev に渡った内容を検証します。
- `tests/helpers.ts` は `cli(...)`、`command(...)` / `commandExit(...)`（研究用ランナーの `do`・`session`）、`call(tool, input)`、`research(...)`、`readEvents(log)`、`tmpPath()`、`inDirectory(dir, fn)` を提供します。
- テストファイルは並列実行されます（`vitest.config.ts` で `fileParallelism: true`、ローカル最大 6 ワーカー / CI 最大 3 ワーカー）。各テストファイルは 1 テーマに絞り、ワーカー間で偏らないようにしてください。
- ブラウザテストは実際の Linux Chrome で動かします（上の並列実行の設定、タイムアウト 60 秒）。Chrome がリークしないよう、必ず `isolate()` の `cleanup()` を呼んでください。
- フィクスチャは `tasks/fixtures/` 配下のローカルファイルです。外部ネットワークや有料 API は使いません。
- 研究の実行で使う研究用サーバ（`research/wiz-browser.ts start --task`）と、`finish` に到達しない実行の見張り（`research/session-reaper.ts`）は、[研究ツール](docs/research/tools.md#タスクページの配信)にあります。

### golden 出力

`tests/golden/cases.json` は基準出力を保持し、`tests/golden.test.ts` が文字単位で比較します（`render`・`describePlan`・Jev の state と質問・一覧スキャン出力など）。エージェントや Jev が読む文字列は実験の変数の一部です。

- エージェント表示や Jev 送信に使う値はテンプレート文字列の既定変換に頼らず、`src/core/format.ts` の `quote`・`show`・`toJson` を使ってください（`toJson` は `Map` の順序を保ちます）。
- 意図的に変更する場合は実験の変数として扱い、`npm run test:golden:update` で更新し、`cases.json` の差分を確認して理由をコミットメッセージに残してください。`tests/golden/pages.json` は固定入力です。

### 開発・テスト用の環境変数

ユーザー向けの全環境変数（`TYPESAFE_API_KEY`・`TYPESAFE_MODEL`・`WIZ_BROWSER_HOME`・`WIZ_BROWSER_ENGINE`・`WIZ_BROWSER_MEMORY` 等）は [環境変数](docs/reference/configuration.ja.md#環境変数) を参照してください。開発・テスト専用の変数は次のとおりです：

| 変数 | 用途 |
| --- | --- |
| `TYPESAFE_API_KEY`, `CLOUDFLARE_API_TOKEN`, `OPENAI_API_KEY` | `vitest.config.ts` で空文字 `""` に固定し、親シェルのトークンがテストへ漏れるのを防ぐ（トークン処理を検証するテストは明示的にスタブする） |
| `WIZ_BROWSER_LOG` | ログファイル出力先の上書き（通常利用向けでもあるため[環境変数](docs/reference/configuration.ja.md#環境変数)も参照。テストでも使用） |
| `WIZ_BROWSER_SCREENSHOTS` | `1`（または `screenshots: true`）で開始時・各操作後・`restart` 後に `<log>-screenshots/` へ PNG を保存（既定オフ。stdout や Jev 入力は不変）。`tests/setup.ts` は各テストで `""` に固定（テストが自分で有効にする。シェルの設定を引き継がない） |
| `WIZ_BROWSER_HAR` | `1`（または `har: true`）で実行ログ横に `<log>.har` を保存。`tests/setup.ts` は各テストで `""` に固定 |
| `WIZ_BROWSER_SETTLE_QUIET_MS` | 観測ごとの静定待ち時間（ms）。`vitest.config.ts` は `40` でフィクスチャの静定待ちを短縮（製品の既定は `150`）。静定挙動そのものを検証するテストは自分で `150` に固定する |
| `WIZ_BROWSER_STARTUP_MS` | ブラウザ起動タイムアウト（ms）。`vitest.config.ts` は `45000`、製品の既定は `15000` |
| `WIZ_BROWSER_ENGINE` | `tests/setup.ts` は各テストで `chrome` に固定する（出力がマシンにあるブラウザに依存しないようにするため） |
| `WIZ_BROWSER_RESEARCH_WEB` | `vitest.config.ts` は `0` に固定する。既存のブラウザテストは `file:` のフィクスチャを使い続け、研究用サーバのテストだけが明示的に有効にする |
| `WIZ_BROWSER_RESEARCH_BATCHES` | `tests/setup.ts` は各テストで専用の一時 `batches.db` に固定する（batch の順番待ちのデータベースは[研究ツール](docs/research/tools.md#順番待ち)を参照） |

研究用の `WIZ_BROWSER_RESEARCH_WEB_IDLE_MS`・`WIZ_BROWSER_RESEARCH_SESSION_IDLE_MS` は [研究ツール](docs/research/tools.md#タスクページの配信)を参照してください。

## コミットとプルリクエスト

- `main` からブランチを切り、CI を通します。
- `.env`、`runs/`、`state/`（保存プロファイル・ログイン・バッチ状態を含む）、`.claude/settings.local.json` はコミットしません（`.gitignore` 済み）。

### 文書

- 文書は読者ごとに置きます。利用者向けは `docs/guide/` と `docs/reference/`、開発者向けは `DEVELOPMENT.md`、仕組みと理由は `docs/design/`、実験の動かし方は `docs/research/` です。同じ説明は1か所だけに書き、ほかからはリンクします。
- 利用者と開発者向けの文書は、英語（`name.md`）と日本語（`name.ja.md`）の組にし、見出しをそろえます。設計と研究の文書は日本語だけです。
- ファイル名は英語にします。
- 設計書には今のコードを書きます。章は、目的、設計、判断と却下した案、測定、制限です。検討メモは、決着したら結果を設計書に移して消します。経過は Git に残ります。
- `tests/docs.test.ts` が、リンク、ファイル名、日英の組を確かめます。

## リリース

```bash
node scripts/release.ts X.Y.Z --dry-run   # 読み取りのみ：今の段階と残りの操作を表示
node scripts/release.ts X.Y.Z
```

作業ツリーが clean で依存をインストール済みのチェックアウトで、書き込み権限のある `gh` にログインして実行します（リリースの commit で pre-commit の check と unit テストが走り、CI で `unit`・`browser` 両方を含む全チェックを実行します）。スクリプトは次を行います。

1. `origin/main` から `release/X.Y.Z` を作り、`npm version X.Y.Z --no-git-tag-version`、commit、push して pull request を作ります。
2. すべてのチェック（ruleset で必須でないものを含む `check`・`package`・`test`・`verify-tasks`）の完了を待ち、1回だけ確認してから、検査した head をマージします。
3. マージ commit に GitHub Release `vX.Y.Z` を自動生成のノート付きで公開します。これで `.github/workflows/release.yml` が起動します。

**続けて、GitHub Actions で `npm` environment を承認してください。** `release.yml` が `wiz-browser@X.Y.Z` を公開します。

ドキュメント内ではバージョン固定せず常に `wiz-browser@latest` と書きます（`tests/version.test.ts` で検証）。`npm version` を手で実行するときは `--no-git-tag-version` を付けてください。

`release.yml` はタグと `package.json` の一致・`main` ブランチであることを確認し、テスト実行後に npm trusted publishing で公開します（ローカルから `npm publish` しないでください）。`prepublishOnly` が `npm run check && npm run build && npm run check:package` を実行し、配布物が `dist/`・`assets/`・ライセンス・README だけであることを保証します。

### リリースが止まった・失敗したとき

何が残っていて次に何をするかを表示します。同じコマンドをもう一度実行すると、すでにある branch・pull request・マージ・タグから続けます。削除や force push はしません。公開そのものが失敗したときは失敗した job を再実行し、コードが原因ならタグは動かさず、直して次の patch 版をリリースします。

## サードパーティのコード

`assets/snapshot/`、`src/policies/base.ts`、`src/policies/jev.ts`、`tasks/fixtures/hotel.html` は [jev-ultrafast](https://github.com/browser-use/jev-ultrafast)（MIT）を改変したものです。帰属コメントと `THIRD_PARTY_LICENSE_jev-ultrafast.txt` を保持してください。
