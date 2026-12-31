# AI レビュー体制と決定論的品質ゲート

## 目的

プルリクエストの品質担保を「AI に頼らない決定論的チェック」と「2 段階の AI レビュー（GitHub Actions 上の Pi による一次＋Orca Bot 深掘り）」へ役割分担し、以下を両立する。

- 循環参照・依存境界・秘密情報・`AGENTS.md` 不変条件などの機械判定できる品質基準を、API コスト 0 で常時強制する。
- ドキュメント修正や安全な依存更新などの Low リスク PR を 24 時間自動でレビュー・マージ完結させ、人のレビュー負荷を Medium / High リスク PR に集中させる。
- 無限指摘（コメントの往復・自動修正の無限連鎖・スタイル指摘ノイズ）をステートマシンとハード上限で構造的に防ぐ。

## 設計

### 1. 決定論的品質ゲート（AI 不使用）

- **`tests/architecture.test.ts`**（`npm run test:unit`・pre-commit・CI で常時実行）:
  - `src/**/*.ts` の循環参照 0 件を強制する。
  - モジュール層境界（`src/` から `research/`・`tasks/` への参照禁止、`src/core/`・`src/ipc/` の独立、`src/mcp/server.ts` のブラウザ層隔離）を検証する。
  - `src/` 内の直接 AI SDK・ホスト CLI・`.env` ローダー呼び出し禁止、全 `biome-ignore` の理由記載、`examples/playbooks/` の `draft` 維持、秘密情報パターン非混入を検査する。
  - `src/`・`research/` の新規ファイル 350 行上限および既存大型ファイルの上限ラチェットを維持する。
- **`.github/workflows/pr-gates.yml`（必須チェック `pr-gates`）**:
  - `actionlint`（ワークフロー変更時）、`actions/dependency-review-action`（High 以上脆弱性・禁止ライセンス遮断）、および `scripts/review/pr-triage.ts`（決定論リスク判定と `risk:*` ラベル同期）を全 PR で実行する。

### 2. 2 段階ハイブリッド AI レビュー

Stage 1 と Stage 2 は共通の憲章（`.github/review/charter.md`）、リスク判定（`scripts/review/risk.ts`）、および単一管理コメント内ステート（`scripts/review/state.ts`、`<!-- wiz-ai-review:state {...} -->`）を共有する。

| 段階 | 実行基盤・モデル | 主な責務 |
| --- | --- | --- |
| **Stage 1** | GitHub Actions / GitHub Agentic Workflows の Pi エンジン / OpenRouter（`deepseek/deepseek-v4.1-flash-1214`） | 24 時間常時稼働。リポジトリのファイルを読んでレビューする。ラベル、判定、自動マージはスクリプトが決める |
| **Stage 2** | Orca Bot（`wiz-pr-reviewer` / `antigravity`・Gemini サブスク） | `ai-review:deep-needed` ラベル即時起動＋5 分間隔ゼロトークン precheck（`scripts/review/orca-precheck.ts`）。5 観点（Correctness & Invariants / Security & Privacy / Architecture & Maintainability / Performance & Token Efficiency / Docs, Skills & Packaging）の深掘りレビュー、隔離 worktree での安全自動修正、最終判定を行う |

### 3. 無限指摘防止と安全自動修正

- `MAX_REVIEW_ROUNDS = 2`（Round 1 はフルレビュー、Round 2 は P0/P1 修正とリグレッションのみを見る `verify_only` で新規 P2 禁止、P3 は常時禁止）。
- `MAX_AUTOFIX_COMMITS = 2`（1 回あたり 5 ファイル・80 行以内、`tests/golden/`・`.github/workflows/`・`src/mcp/schemas.ts`・`src/storage/auth.ts` 等はハード禁止）。
- 自動修正は件名を `fix(ai-autofix): ` で始めて `AI-Autofix: true` トレーラーを付け、ローカルで `npm run check` と該当テスト全通過後に fast-forward push する。Stage 1 は `AI-Autofix: true` コミットを検知すると AI 再レビューをスキップし、決定論 CI ゲートの通過確認のみを行う。
- フィンガープリント重複排除、`[wontfix] <fingerprint>` による却下記憶（Stage 1 はリポジトリの所有者・メンバー・共同作業者のコメントだけを数える）、`ai-review:paused` サーキットブレーカーラベルを備える。

### 4. リスク合成と自動マージ

- `AGENTS.md`、`.github/review/`、`scripts/review/` の変更は決定論で `high` にする（レビューの規則とレビュー自体の変更を人に回す）。`package.json` の `version` の変更も `high` にする（リリースの PR は `scripts/release.ts` が人に確かめてからマージする）。ただし判定は PR 側のスクリプトとワークフローで動くため、判定そのものを書き換える PR は防げない。
- Stage 1 は、差分が 55,000 文字を超える場合は `low` でも自動マージしない（モデルが全部読んだかをスクリプトで確かめられないため）。通常は Stage 2 へ引き継ぎ、`ai-review:gha` では人に回す。
- `finalRisk = max(deterministicRisk, stage1AiRisk, stage2AiRisk)` とし、AI が決定論リスクを引き下げることは禁止する。
- `finalRisk === "low"` かつ未解決 P0/P1 = 0 かつ Draft / 停止ラベルなしの場合に限り、`gh pr merge --auto --merge` で自動マージを有効化する（リポジトリの merge commit 慣習と `.github/workflows/check.yml` の post-merge スキップ最適化を維持するため `--merge` を用いる）。

### 5. Stage 1 の分担

`.github/workflows/pi-review.md` は、判断をスクリプトと AI に分ける。判定スクリプトは base ブランチのものを実行する（ワークフロー自体を書き換える PR は防げない）。AI はコードを読んで指摘と AI 側のリスクを返すだけで、bash も編集も使えない。

| ジョブ | 担当 | 内容 |
| --- | --- | --- |
| `gate` | `scripts/review/stage1.ts gate` | 実行するか（`paused`、レビュー済み SHA、`AI-Autofix: true`、回数上限）を決める。リスク、観点、既出の指摘を Pi に渡す |
| `agent` | Pi | 指摘（JSON）、要約、AI 側のリスク |
| `submit_review` | `scripts/review/stage1.ts publish`、`outcome.ts` | 指摘の整形と重複除去、管理コメント、ラベル、自動マージ |

- 自動マージするのは、`low`、P0/P1 なし、指摘を読み取れた、差分が 55,000 文字以下、Draft でも `do-not-merge` でもない場合だけ。`--match-head-commit` でレビューしたコミットに限る。
- 追加 push があると、`pr-gates.yml` の `revoke-approval` が以前の自動マージ、`ai-review:approved`、`ai-review:deep-needed` を取り消す。必須の `pr-gates` はこのジョブを待つので、未レビューのコミットは自動マージされない。
- エージェントが失敗した場合は何も承認しない。`orca-precheck.ts` が push から 20 分後に Stage 2 へ回す。
- `ai-review:gha` ラベルは、Stage 2 の代わりに Stage 1 だけで全観点を見る。
- 既定の脅威検出は Copilot の認証が要るため無効にしている。
- `pi-review.md` を直したら `gh aw compile pi-review`（gh-aw v1.4.8）で `.lock.yml` を作り直し、両方をコミットする。`.lock.yml` は `pr-gates` の actionlint の対象外。

## 判断と却下した案

- **全レビューを GitHub Actions のみで完結させる案（却下）**: 高性能モデルを常時 API 課金するとコストがかさみ、実 Chrome テストを伴う安全な自動修正も CI ランナー権限・時間の制約が大きい。一次スクリーニングと Low リスク完結を安価な OpenRouter モデルに任せ、深掘りと自動修正をローカルサブスクの Orca Bot に分離した。
- **全レビューを Orca Bot のみに一本化する案（却下）**: ローカル PC / Orca が起動していない時間帯はドキュメント修正や Dependabot PR まで停止する。2 段階分担により Low リスク PR の 24 時間自動マージと、`ai-review:gha` ラベルによるオフライン時代行の両方を確保した。
- **自動マージに `--squash` を使う案（却下）**: `.github/workflows/check.yml` の `main` push 時テストスキップはマージコミットの 2 番目の親ツリー比較（`HEAD^2^{tree}`）を前提としているため、`--merge` に統一した。

## 制限

- Stage 1 AI レビューは Repository Secret `OPENROUTER_API_KEY` が必要（未設定やエージェントの失敗時は、precheck が Stage 2 へ回す）。
- セキュリティ上、外部 Fork からの PR には `OPENROUTER_API_KEY` と書き込みトークンを渡さず、決定論リスク判定の読み取り実行のみを行い人レビュー必須（`high`）とする。
- Stage 2（Orca Bot）は Orca ランタイム稼働中に動作する。ローカル PC 停止中に中・高リスク PR の AI レビューが必要な場合は `ai-review:gha` ラベルを使用する。
- 稼働状況は `orca automations list` と `orca automations runs --id <id>` で確認できる。特定 PR の自動レビューを一時停止したい場合は `ai-review:paused` ラベルを付与する。
