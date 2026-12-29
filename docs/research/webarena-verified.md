# WebArena-Verified でのベンチマーク測定ガイド

[ServiceNow/webarena-verified](https://github.com/ServiceNow/webarena-verified) を使って `wiz-browser` の決定論的・オフライン評価を行う手順です。研究用リポジトリ限定（`research/` と研究用スキル）で、npm 配布物には含まれません。

> [!IMPORTANT]
> `AGENTS.md` の規則に従い、WebArena-Verified の採点結果も検証 `verify()` として扱います（`tasks/` と同じ ok / ng / pending に統一。実装は WebArena の評価器で、得点は検証の詳細として残します）。失敗実行もログ・出力から除外しません。

## 1. 環境の起動（Docker）

評価対象のサイトを `uvx webarena-verified env start` で起動します。`research/batch.ts` 経由の実行では、順番待ちを終えて実行の順番が来た時点で、そのbatchが必要とするサイトが到達できなければ自動で起動します（手動の `env start` は単体実行用です）。

```bash
uvx webarena-verified env start --site shopping_admin
# 他サイト例: shopping, reddit, gitlab, wikipedia, map
```

- **メモリ・逐次実行の注意**: `gitlab` コンテナ単体で約 3 GiB RAM を消費するため、8 GiB 程度の環境で複数サイトを同時起動すると headless Chrome の起動に失敗しやすくなります。使わないサイトは `npm run webarena -- stop-site --unused --keep <SITES>`（全停止は `--all`、単体は `--site <SITE>`）で停止してください。`research/batch.ts` は `gitlab` を含むタスク（マルチサイト含む）を `--parallel > 1` でも自動で逐次実行し、不要コンテナが起動中なら開始前に `WARNING:` で知らせます。
- **`MUTATE` タスクの独立性**: 同一コンテナで `MUTATE` タスクを連続実行すると前の変更が環境に残ります。厳密な再現・比較を行うラウンド前後には `uvx webarena-verified env stop --site <SITE> && uvx webarena-verified env start --site <SITE>` でコンテナを再作成して環境を初期化してください（`research/batch.ts --reset-serial` では、状態を持たない読み取り専用サイト `wikipedia`・`map` の再作成は自動的にスキップされます）。
- **`wikipedia` サイトの注意**: `wikipedia`（Kiwix ZIM）は起動時に `--data-dir <PATH>` が必須です。`WEBARENA_WIKIPEDIA_DATA_DIR`（または `config.json` の `environments.wikipedia.extra.data_dir`、手動時は `start-site` / `reset-site --data-dir PATH`）を設定しておくと、`research/batch.ts` の自動起動やコンテナ再作成時に引き継がれます。
- **`map` サイトの注意**: `map` は通常の Docker 起動だけでは完結せず、OSM / Nominatim / OSRM 用の大容量バックエンドデータ（数百 GB 規模）が別途必要になります。

## 2. データセットの取得

`state/`（`.gitignore` 済み）へデータセットを取得します。

```bash
mkdir -p state/webarena
# 全 812 タスク
uvx webarena-verified dataset-get --output state/webarena/webarena-verified.json
# または Hard 部分集合（258 タスク）
uvx webarena-verified subset-export --name webarena-verified-hard --output state/webarena/webarena-verified-hard.json
```

## 3. 設定（同梱・Auto-Login 対応）

既定の設定はリポジトリに同梱する `research/webarena/config.json` です。資格情報は upstream（webarena-verified / web-arena-x）が公開しているテスト環境のアカウントのみで、秘密情報ではありません。pull しただけではこのファイルがそのまま使われ、カスタムポートや別環境で上書きしたい場合は `WEBARENA_CONFIG` で別パスを指定するか、コマンドの `--config` を渡します（旧 `state/webarena/config.json` も、環境変数も明示パスも無い場合の最終フォールバックとして残します）。以下は同梱ファイルの内容です。

```json
{
  "test_data_file": "state/webarena/webarena-verified.json",
  "agent_response_file_name": "agent_response.json",
  "trace_file_name": "network.har",
  "eval_result_file_name": "eval_result.json",
  "environments": {
    "shopping_admin": {
      "urls": ["http://localhost:7780/admin"],
      "active_url_idx": 0,
      "use_header_login": true,
      "credentials": { "username": "admin", "password": "admin1234" }
    },
    "shopping": {
      "urls": ["http://localhost:7770"],
      "active_url_idx": 0,
      "use_header_login": false,
      "credentials": { "email": "emma.lopez@gmail.com", "password": "Password.123" }
    },
    "reddit": {
      "urls": ["http://localhost:9999"],
      "active_url_idx": 0,
      "use_header_login": false,
      "credentials": { "username": "MarvelsGrantMan136", "password": "test1234" }
    },
    "gitlab": {
      "urls": ["http://localhost:8023"],
      "active_url_idx": 0,
      "use_header_login": false,
      "credentials": { "username": "byteblaze", "password": "hello1234" }
    },
    "wikipedia": {
      "urls": ["http://localhost:8888"],
      "active_url_idx": 0,
      "use_header_login": false
    },
    "map": {
      "urls": ["http://localhost:3000"],
      "active_url_idx": 0,
      "use_header_login": false
    }
  }
}
```

- `shopping_admin`（`use_header_login: true`）は `X-M2-Admin-Auto-Login` ヘッダーで、`shopping`・`reddit`・`gitlab`（`use_header_login: false` + `credentials`）はローカルテスト環境向けフォーム送信で、いずれも `start` 時の **HAR 記録開始前** に事前認証して Chrome にセッション Cookie を定着させます。資格情報は CLI 引数・ホストエージェント・Jev・`network.har` のいずれにも渡りません。
- `--auth NAME` を明示した場合は事前認証をスキップし、保存済みログインをそのまま使用します（`--auth` や事前認証で開いたページは Jev に送信されます）。

## 4. 事前チェックとタスク一覧

資格情報や期待値（`eval` / `expected`）を一切表示せずに、環境確認と対象タスクの抽出ができます。

```bash
# データセット・空きメモリ・サイト疎通・認証方式（秘密は非表示）を確認
npm run webarena -- doctor --sites gitlab

# サイト別・テンプレート代表タスクを一覧表示（中断後の未実行だけ絞る場合は --pending --out-dir DIR）
npm run webarena -- list --sites gitlab --one-per-template
```

## 5. タスクの実行

コーディングエージェントから `/wiz-browser-webarena-research <TASK_ID>`（またはサイト指定のまとめ実行）を実行します（直接コマンドを叩く場合は以下）。

```bash
# タスクの公開情報だけ確認（eval / expected は出力されない）
npm run webarena -- info --task-id 108

# セッション開始・Jev 実行（network.har を自動記録; start / finish もエイリアスとして対応）
npm run webarena -- do --task-id 108 --out-dir runs/webarena/round1 --step "..."

# 必要なら read / act / do --note で続行

# 終了（network.har フラッシュ + agent_response.json 出力、--eval で即時採点も可）
# --eval は既定で 1 行サマリーのみ出力。全文ログを見たい場合は --verbose を併用
npm run webarena -- session close \
  --status done \
  --task-type RETRIEVE \
  --wa-status SUCCESS \
  --retrieved-data '[{"month": "Jan", "count": 12}]' \
  --reason "Retrieved monthly counts from sales report" \
  --eval
```

複数タスクの実行は、1 件ごとの新しいセッションを acpx 経由のホストエージェント（`acpx --approve-all exec`、ホストの認証方式は AI ツール側に一任）で並列に実行します（端末に進捗の表。並列数は [tools.md](tools.md) の「並列と出力」）。claude 以外は実機での確認が限られ、データセット・設定の読み取り拒否（guard）は claude・codex・agy・opencode・pi が強制します（codex は `CODEX_CONFIG` の PreToolUse フックによる拒否のため既知の穴があり、pi は実モデルの実セッションでは未確認）。質問には答えず、質問で止まった実行は `needs_input` として成功に数えません。前提と未確認項目は [一括検証の前提](batch-verification.md) を参照してください。研究用スキルに複数の ID やサイトを指定すると、これが使われます。サイトのデータを変えるタスクは `--serial` に指定し、他がすべて終わってから 1 件ずつ実行します。`--model` はユーザーがモデルを指定したときだけ付けます（省くと呼び出し元のエージェントに応じた既定を使い、OpenCode ではそのセッションで最後に選んだモデルを使います）。

```bash
npm run batch -- --tasks webarena/0,webarena/11,webarena/423 --serial webarena/423 --out runs/webarena/round1
```

出力ディレクトリには実行メタデータ（`run_meta.json`）と、タスクごとに以下が生成されます。

- `runs/webarena/round1/<task_id>/network.har`（権限 `0600`。記録時は run ごとに一意な `network-<stamp>-<乱数>.har` に書かれ、終了時に採点が読まない静的アセット（`.js`・`.css`・画像・フォント）の entry と、JSON・フォーム・multipart 以外のレスポンス本文を取り除いてから正準名へ複製される。採点の結果は変わらない）
- `runs/webarena/round1/<task_id>/agent_response.json`（権限 `0600`）
- `runs/webarena/round1/<task_id>/wiz-browser.jsonl`（wiz-browser 実行ログ）
- `runs/webarena/round1/<task_id>/eval_result.json`（採点後）

## HTML レポート

`WIZ_BROWSER_SCREENSHOTS=1` で実行したラウンドは、画面付きの HTML レポートにできます（一括実行では自動で作成）。`DIR/index.html` とタスクごとのページ（`DIR/<ID>/<ID>.html`）に、タスク内容、採点と状態、計画、各ステップと画面、各ファイル（`eval_result.json` を含む）へのリンクが並びます。

```bash
npm run webarena -- html --output-dir runs/webarena/round1
```

どのステップまで想定どおりだったかは自動では判定しません。ログを調べた結果を `DIR/notes.json`（`{"491": {"ok_until": 9, "summary": "…", "detail": "…"}}`）に書いて再実行すると、一覧とステップの色分けに反映されます。`eval_result.json` からは score と status だけを読みます。画面には入力値が写り、HAR には Cookie が含まれるため、レポートは共有しないでください。

## 6. 一括オフライン採点と集計レポート

```bash
npm run webarena -- eval --output-dir runs/webarena/round1
# またはタスク・サイト絞り込み
npm run webarena -- eval --output-dir runs/webarena/round1 --task-ids 0,1,2 --sites shopping_admin

# 失敗・未完了を含む全タスクの Markdown / JSON 集計表を出力（期待値詳細は非表示。studied-tasks.md に基づき unseen / studied / excluded を分離集計）
npm run webarena -- report --output-dir runs/webarena/round1
npm run webarena -- report --output-dir runs/webarena/round1 --format json
```
