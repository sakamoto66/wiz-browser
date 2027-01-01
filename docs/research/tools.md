# wiz-browser の研究ツール

日本語 | [文書の案内](../README.md)

研究実験を動かす人（batch・ダッシュボード・研究用サーバを使う人）向けの、コマンドを引くための文書です。コードを変えるだけの人は読む必要がありません。コードの変更と配布は [DEVELOPMENT.ja.md](../../DEVELOPMENT.ja.md) を参照してください。

## 概要

`tasks/`（独立検証 `verify()` つきの研究タスクとローカル HTML フィクスチャ）と `research/`（研究専用エントリポイント）は研究用リポジトリにだけ置き、npm の配布物に含めません。配布する CLI/MCP に `--task` を戻しません（[AGENTS.md](../../AGENTS.md)）。研究の実行は `/wiz-browser-research NAME` で行います。

関連するコマンド:

| コマンド | 役割 |
| --- | --- |
| `npm run smoke -- --task NAME` | モデルなしの SCRIPT スモーク実行（`research/smoke.ts`） |
| `npm run batch -- ...` | タスクの一括実行（`research/batch.ts`。[タスクの一括実行](#タスクの一括実行)） |
| `node research/train-playbooks.ts ...` | 承認済み Playbook の学習・蒸留（`research/train-playbooks.ts`。[Playbook 学習モード](#playbook-学習モード)） |
| `npm run progress` | マシン全体のダッシュボード、または実行の進捗の一覧（`research/progress.ts`。[進捗と結果を見る](#進捗と結果を見る)） |
| `npm run batches` | 直近の batch の OK/NG（`research/batches.ts`） |
| `npm run batch-sessions -- DIR [DIR...]` | バッチ終了後のセッションの読み直し（`research/batch-sessions.ts`） |
| `npm run webarena` | WebArena-Verified の採点・報告（`research/webarena.ts`） |
| `npm run research-web up` / `down` | 研究用サーバの手動起動・停止（`research/web.ts`） |

## タスクページの配信

### 研究用サーバ

`node research/wiz-browser.ts do --task NAME`（`start` / `finish` も互換エイリアスとして、`session close` / `do --close` と同様に使えます）はリポジトリ内のタスクページを loopback HTTP で自動配信するため、`file:` URL を開けないエンジンでも同じタスクを実行できます。

- ポートは OS が空きものを選び、`/` には `tasks/fixtures/` と `research/sites/` の HTML ページへのリンクを表示します。
- 最後のアクティブなタスクが終わるとサーバも停止します。`research/batch.ts` は、`session close` / `finish` されないまま残ったセッションの分も、その実行の acpx プロセスが終わった後に解放します。
- 自動起動のサーバは30分間リクエストがなければ、未終了のセッションがあっても自分で停止します（`WIZ_BROWSER_RESEARCH_WEB_IDLE_MS` はテストで上限を短くするためのもので、batch の実行には渡りません）。
- 手動では `npm run research-web up` / `npm run research-web down` を使い、起動済みの手動サーバは再利用して終了時にも残します。

### 終了に到達しない実行の見張り

`session close`（または `finish` / `do --close`）に到達しない研究の実行は、ブラウザを残しません。

- `research/batch.ts` は、実行の acpx プロセスが終わった後、残ったセッションのブラウザを停止します。
- 研究のコマンドが開くブラウザ（`do`、`start`）にはすべて見張り（`research/session-reaper.ts`）が付き、セッションと実行ログが30分間更新されず、実行中のコマンドもなければブラウザを停止します（`WIZ_BROWSER_RESEARCH_SESSION_IDLE_MS` はテストで上限を短くするためのもので、batch の実行には渡りません）。セッションの記録と実行ログは残ります。
- 30分を超えて放置され、見張りがブラウザを止めた後の `session close` / `finish` は、`verify()` がページに届かないので `verified=false` になります。

## タスクの一括実行

### 使い方

リポジトリのルートから実行します（`node research/batch.ts …` でも同じです）。

```bash
npm run batch -- [--tasks A,B,webarena/0] [--webarena 0,11] [--model MODEL] --out DIR [--agent claude|codex|agy|opencode|pi] [--repeat N] [--parallel N | --max-parallel N] [--serial A,B,webarena/0] [--full] [--playbooks off|on|DIR]
```

- `--tasks` と `--webarena` は、どちらか一方または両方を指定します。スラッシュのない `--tasks` の項目は `tasks/` のタスク（`verify()` で検証）、`webarena/ID` は WebArena-Verified のタスクです。`--webarena ID` は `--tasks webarena/ID` と同じで、両方を 1 回のバッチで実行できます。
- 2 つの研究スキルは、複数タスクを指定するとこれを使います。
- `--serial` のタスクは他がすべて終わってから 1 件ずつ実行します（サイトのデータを変えるタスク）。
- バッチの途中で `--eval-every N`（既定 10 件ごと、`0` で最後だけ）に採点します。
- `--max-ng N` を指定すると NG が N 件に達した時点でそれ以上の実行を始めません。
- `--playbooks off|on|DIR`（既定 `off`）で学習済み Playbook の持ち込みを制御します。`off` は `research/playbooks/`・`.wiz-browser/playbooks/` のいずれも持ち込みません。`on` はリポジトリ管理の `research/playbooks/` を各実行の隔離 `home/playbooks/` へコピーし（`cleanCommit()` の検査対象）、`DIR` は指定ディレクトリをコピーします。`tasks/` の実行に渡すのは、タスクの `SITE` と同じ名前のフォルダだけです。`results.jsonl` の行には `playbooks`（`"off"` / `"research/playbooks"` / パス）と参照時は `playbooks_hash` が付き、異なる条件の混在は拒否されます（従来の `--memory` / `--memory-from` は廃止しました）。
- 20 分で `run_end` がない実行は記録して次へ進み、再試行しません。
- 実行に持ち込まれるファイル（docs・tests・指示ファイル・サイト記憶などを除く）に未コミット変更・未追跡ファイルがある場合と、DIR の行や次の実行の commit が違う場合は停止します。DIR はリポジトリ外か git の無視対象にします。

### クラウドで実行する（`--remote claude-cloud`）

```bash
node research/batch.ts --webarena 453,454,458,471 --serial webarena/453,webarena/454,webarena/458,webarena/471 \
  --reset-serial --model sonnet --remote claude-cloud --workers 4 --out runs/webarena/NAME
```

書き込み系のタスクは同じサイトのコンテナを使うので、1台では1件ずつになります。`--remote claude-cloud` は Claude Code のクラウドセッションを `--workers` 台（既定は4）起動し、タスクを順に配ります。各セッションは VM と Docker を1つずつ持ち、`research/batch/remote/worker.sh` が準備、通常の batch の実行、`--out` の送り返しを行います。手元は届いた順に `--out` へ取り込み、通常の batch と同じ形（`results.jsonl` とタスクのフォルダ）にしてから採点と集計をします。

- **実行の切り替え:** 違うのは実行の仕方（`research/batch/local/` と `research/batch/remote/`）だけで、タスクの指定、`results.jsonl` との突き合わせ、集計は共通です。同じ `--out` をもう一度渡すと、行がないタスクだけを作ります。
- **混ぜない:** クラウドの行には `executor: "claude-cloud"` が付きます。手元の行がある `--out` は使えません。クラウドの VM は IPv6 が無効なので、nginx の `listen [::]:80` を消した派生イメージを使います。手元の結果とは条件が違います。
- **範囲:** 確認できているのは `shopping_admin` の WebArena タスクだけで、ほかのサイトと `tasks/` は指定できません。ホストは claude だけです。
- **受け渡し:** 手元で受信サーバーと cloudflared の一時トンネルを起動し、各セッションが `tar.gz`（1件100MBまで）を送ります。受け付けるのは乱数のトークンを含むアドレスへの `PUT` だけです。実行中は手元をスリープさせないでください。
- **時間の上限:** 1台の batch は2時間までです（セッションのバックグラウンドタスクの上限）。135分届かない担当は打ち切り、その分は行なしになります。
- **利用枠:** セッションは手元と同じサブスクの利用枠を使います。

事前に必要なもの:

| 場所 | 必要なもの |
|---|---|
| 手元 | `claude`（claude.ai でログイン）、`cloudflared`、`script`、`tar` |
| GitHub | 連携済みで、今のブランチの HEAD を push してあること |
| クラウドの環境設定 | 許可ドメイン `api.typesafe.ai` と `*.trycloudflare.com`、環境変数 `TYPESAFE_API_KEY` |

### ブラウザツールの比較（`--arms`）

```bash
npm run batch -- --tasks A,B --arms wiz,chrome --model MODEL --out DIR [--repeat N] [--cdp URL]
```

同じタスク、ホスト（claude）、指示文、Chrome で、ブラウザ操作のツールだけを変えて比べます。`wiz` は wiz-browser の MCP、`chrome` は Claude Code の Claude in Chrome（`--chrome`）です。

事前の準備（WSL と Windows の Chrome）:

- 比較専用のプロファイルで Chrome を起動し、Claude in Chrome 拡張を入れてログインします。`chrome.exe --remote-debugging-port=9333 --user-data-dir=<専用フォルダ>`。接続先が違う場合は `--cdp` で指定します。
- ほかの Chrome は、バックグラウンド実行も含めて終了します。同じアカウントの拡張が接続されていると、そちらが操作されることがあります。batch は `chrome` の実行の前に確かめて停止します（確かめられない環境では警告だけ）。
- WSL での Claude in Chrome は公式には非対応です。Claude Code の更新で動かなくなる可能性があります。

揃える条件:

- 指示は `Use the browser tools.` + GOAL + 開始 URL + タブを開いたままにする指定です。ツール名は伝えません。
- 組み込みツールは ToolSearch だけです。ホストは acpx のアダプタ経由で、PATH の `claude` を `CLAUDE_CODE_EXECUTABLE` のラッパーから起動します。claude.ai のコネクタは無効にします。
- 1件ずつ実行し、タスクごとに構成を続けて回します。`--repeat` の回ごとに順番を入れ替えます。
- claude 以外のホスト、WebArena、`--parallel`、`--playbooks on|DIR`、`--shared-browser`、`WIZ_BROWSER_ENGINE` とは併用できません。

判定は両方ともタスクの `verify()` です。`wiz` は終了時にタブが消えるので `run_end` の判定を使い、`chrome` はホストの終了後に専用 Chrome に残ったタブで判定します。タブがなければ `ng` です。

行には `arm`、`cost_usd`（`host_cost_usd` + `jev_cost_usd`）、`jev_input_tokens`、`tool_calls`、`page_script_calls` が追加されます。`host_cost_usd` は Claude Code が報告する値（定価換算）、Jev は入力 100万トークン $0.042（第三者の記事の値）で計算します。最後に構成ごとの `ARM` 行（費用の合計、成功1件あたりの費用、成功数、時間の中央値、ページの JavaScript を使った実行数）を表示します。`RUN_CLEAN` と `MULTI_SESSION` は表示しません。

### ホストの選択

- `--agent` 未指定時は呼び出し元から自動判定します（Antigravity → `agy`、Claude Code → `claude`、OpenCode → `opencode`、Pi → `pi`、通常端末 → `claude`。Codex は判定されないので `--agent codex` で指定します）。
- `--model` 未指定時は `claude` と `agy` が既定モデル（`claude`: `haiku`、`agy`: `gemini-4-hydrogen`）を使い、`opencode` は依頼元の OpenCode セッションが選択中のモデルを使い、`pi` は Pi 自身の設定の既定モデル（`PI_CODING_AGENT_DIR` または `~/.pi/agent/settings.json` の `defaultProvider/defaultModel`、`piDefaultModel()`）を使い、設定がなければモデルを渡しません。`codex` は既定モデルを持たず、モデルを渡しません。
- ホストごとに違う処理（起動引数、guard のファイル、isolation、既定モデル、呼び出し元の判定）は `research/batch/agents/<tool>/index.ts` に1ツール1フォルダで置き（補助ファイルも同じフォルダ）、`agents/index.ts` に登録します。共通のコードはホストの名前を知りません。

### 実行の起動（acpx）

実行ごとにホストエージェントを **acpx**（Agent Client Protocol のクライアント）で起動します。

- バージョンは `research/batch/acpx.ts` の定数 `ACPX_VERSION` で、`npx -y acpx@0.24.0` として実行します。何かを書く前に `npx -y acpx@0.24.0 --version` を実行して `ACPX 0.24.0` を出し、不一致や起動失敗なら停止します。
- 起動コマンドは `acpx --approve-all --format json --timeout <秒> [--mcp-config <file>] --cwd <dir> <agent> exec "<起動文>"` です（`exec` は保存セッションを作らない1ターンの実行）。
- 実行は **MCP のみ**（README 標準導入に合わせ、実行用ディレクトリの `.claude/skills` や `.agents/skills` にスキルを置かない）で行います。`tasks/` の実行の起動文は `Use wiz-browser. <GOAL> Start page: <url> Use a new temporary session. I cannot answer questions or sign in while you work. If approved playbooks are available for this site, check and use them via browser_playbook / browser_do.` です。`wiz-browser` MCP サーバはホストごとに `research/wiz-browser.ts mcp`（`WIZ_BROWSER_TASK` でタスク指定）へ固定し、ホストが渡した `goal` と `url` を保持したまま `<task>.jsonl` の記録と終了時 `verify()` を実行し、ホストへのツール応答には `verified` を返しません。`tasks/` と `research/` の読み取りは全ホストで guard により拒否します（`claude` は `.claude/settings.json` の `permissions.deny` で `Bash`・`WebFetch` も含め拒否、`codex`・`agy`・`opencode`・`pi` は各ホストの guard で拒否）。
- WebArena の実行の起動文も MCP のみの依頼です（`Use wiz-browser. <intent> Start page: <url> ...` と回答の形。回答は `task_type`・`status`・`retrieved_data` を持つ JSON オブジェクト1つ）。バッチはその JSON を `agent_response.json` に書きます。有効な JSON がない実行には回答ファイルがなく、失敗として採点されます（行の `answered`）。`wiz-browser` MCP サーバは `research/webarena-wiz-browser.ts mcp` に固定し、`WIZ_BROWSER_WEBARENA_TASK` で `browser_do` にサインイン・HAR 出力先・`wiz-browser.jsonl` を取り付けつつ、ホストの `goal` と `url` はそのまま通します。どの実行も `WIZ_BROWSER_HOME` は DIR 下の実行専用です。
- ホスト別の MCP サーバ固定方法:
  - `claude`・`agy`・`pi`: `acpx --mcp-config <runDir>/.wiz-browser-mcp.json`（`env: []` として秘密鍵を `acpx` ログに出さず、子プロセス環境変数を継承）。
  - `opencode`: `<runDir>/opencode.json` の `mcp.servers.wiz-browser` で固定（`--mcp-config` は併用しない。併用すると二重起動になるため）。
  - `codex`: `CODEX_CONFIG` の `mcp_servers.wiz-browser` に `env_vars`（変数名のみ）を指定して固定（`--mcp-config` は使わない。`codex-acp` が ACP `session/new.mcpServers` から `TYPESAFE_API_KEY` や `WIZ_BROWSER_*` を落とすため）。

起動指定:

| ホスト | 起動指定 | 備考 |
| --- | --- | --- |
| `claude` | `--agent "npx -y @agentclientprotocol/claude-agent-acp@0.95.0"` | アダプタを固定。行の `adapter_pinned=true` |
| `codex` | `--agent "npx -y @agentclientprotocol/codex-acp@1.13.1"` | アダプタを固定。行の `adapter_pinned=true` |
| `pi` | `pi` | acpx 内蔵名。アダプタは範囲指定のまま（`adapter_pinned=false`） |
| `agy` | `--agent "agy acp"` | 版は本体の `--version` を `agent_version` に記録 |
| `opencode` | `--agent "<which の結果> acp"` | 版は本体の `--version` を `agent_version` に記録 |

`acpx antigravity`・`acpx opencode` はこの機械で起動しません。

子の環境:

- 許可リスト方式で、ライセンスキー・トークン・呼び出し元のセッション印は渡しません。
- ホストの認証方式（ログインか API キーか）は AI ツール側に一任し、wiz-browser は制御・検査・記録しないので、`*_API_KEY` は渡します（`TYPESAFE_API_KEY`、`CLAUDE_CONFIG_DIR`、`ANTIGRAVITY_APP_DATA_DIR`、`PI_CODING_AGENT_DIR`、`HTTP(S)_PROXY`、`NO_PROXY`、`SSL_CERT_*`、`NODE_EXTRA_CA_CERTS`、システム変数は渡します）。
- それ以外は渡さないので、`CODEX_HOME`・`OPENCODE_*`・`GEMINI_CLI_HOME`・`npm_config_*`・`CLOUDFLARE_*`（`browsers.json` の定義が使う変数）は実行に届きません。
- 呼び出し側の `TYPESAFE_MODEL`（Jev のモデル）は渡します。`WIZ_BROWSER_*` で引き継ぐのは `SCREENSHOTS`・`HAR`・`ENGINE`・`CLOAKBROWSER_*`・`STARTUP_MS`・`PLAN_KNOWLEDGE`・`MEMORY_SITE`・`AUX`・`AUX_VISION`・`PAGE_EXTRACT` だけです。

ログ:

- 保存する acpx のログでは、アカウントのメールアドレスと組織名を含む `_auth/status_update` の行を落とし、他のメールアドレスは `[email]` に置換します。組織名が他の行に出ないことは未確認です。
- 子に渡す `*_API_KEY` の値（8文字以上）は `[secret:名前]` に置換し、ほかのキー形式の文字列は `[key]` に置換します。stderr も同じです。
- ログは `.partial-PID` の名前で書き、メッセージや出力の区切りをまたいでもキーが残っていないことを確かめてから本来の名前にします。残っていれば消して、結果行に `error` を記録します（成否は `verify()` のままです）。中断した実行のログは残りません。強制終了で残った一時ファイルは、同じフォルダに次に書くときに消します。
- 既存のログは `node research/redact-logs.ts [--apply] [DIR]` で、今の環境変数のキーを使って調べます（キーを作り直す前に実行します）。対象は `.ndjson`・`.stderr`・`.log`・`.partial-PID` だけで、`agent_response.json`・`results.jsonl`・`wiz-browser.jsonl`・HAR は調べません。

並列と出力:

- 並列実行は子プロセスで、各実行の `acpx exec` の出力は `--out` 配下の実行ごとのログファイルに保存します。
- 並列数は既定では `AutoParallelController`（`research/batch/local/auto-parallel.ts`）が決めます。`MAX_RUNNING`（`min(物理コア数, 総メモリ / 2GB)`、`research/batch/registry.ts`）から始め、Linux の `MemAvailable` と memory PSI に応じて1件ずつ増減します（実行中の実行は止めません）。増やす上限は `max(MAX_RUNNING, 物理コア数)` で、`--max-parallel N` で変えられます。`--parallel N` を指定すると N に固定し、上限はありません。
- 実行が終わるたびに、batch は自分の端末にダッシュボードの表（`research/progress.ts`、[進捗と結果を見る](#進捗と結果を見る)）を出します。ダッシュボードは自動で開かないので、常時表示したい場合は別の端末で `npm run progress` を実行します。

作業コピー:

- 各実行はチェックアウトのコピー（`AGENTS.md`・`CLAUDE.md`・`GEMINI.md`・`.mcp.json`・`mcp_config.json`・`tests`・`docs`・`state`・`runs`・`coverage`・`.git` は含めず、`node_modules` はリンク。`tasks/` と `research/` は実行の cwd にコピーされます。`tasks/` のタスクでは、全ホストで guard により読み取りとシェル参照を拒否します。WebArena のタスクでは、claude の読み取りツールだけを拒否します）で動きます。claude がスラッシュコマンドとして読むスキルは cwd の `.claude/skills` だけで、cwd がシンボリックリンクだと `node research/wiz-browser.ts` が動かないためです。
- 呼び出し側の `WIZ_BROWSER_SCREENSHOTS`（画面は実行ログの横の `<log>-screenshots/` に保存）と `WIZ_BROWSER_HAR`（HAR は実行ログの横の `<log>.har` に保存）は各セッションに渡します。

### 順番待ち

- **batch はマシンで1つずつ**です。起動順に流し、次の batch は前の batch の実行がすべて終わってから始まります（枠が空いていても待ちます）。実行の後の `eval` と `report` は次の batch を待たせません。
- 待つ batch は `WAIT:` を1行出し、順番が来てから準備処理をします。順番待ちの時間は、実行の 20 分の制限にも `duration_ms` にも含みません。
- 同じ `--out` の batch が終わっていない間は、2つ目の起動をエラーにします。
- 順番待ちと各 batch の実行の記録は SQLite の1ファイル `~/.wiz-browser/research/batches.db` で、すべての checkout と worktree で共有し、`WIZ_BROWSER_HOME` では動きません（`WIZ_BROWSER_RESEARCH_BATCHES` はテスト用に別のファイルを指定します）。
- 常駐プロセスはなく、プロセスがなくなった batch の順番は、次に確認した batch が回収します。
- 待っている間に checkout の HEAD や内容が変わると、これまでと同じく batch は停止します。

順番待ちの限界:

- この機能がない版の batch は待たず、待たれもしません。
- batch を使わない実行は数えません。
- 停止（Ctrl+Z）した batch は順番を持ち続けます。
- 別のユーザー、別の `HOME`、コンテナ、別のマシンの batch は別の順番待ちになります。

### 質問・権限・停止

- 権限は `--approve-all` で全許可し、質問に答える仕組みはありません（ACP 経由の claude には AskUserQuestion がなく、本文で質問して `end_turn` で終わり、agy・opencode も質問を本文に出して終わります）。固定文を送る追加ターンも行いません。
- batch の kill（上限の 2 分後、SIGTERM のあと SIGKILL）、SIGINT・SIGTERM での後始末（実行の停止、作業ディレクトリの削除、終了コード 130・143）、固定したアダプタを実行前に1回取得する処理は、ユニットテストだけで、実プロセスでは未確認です。
- `run_end` がなく、`end_turn` で止まり、最後の発言が `?` か `？` で終わる実行は `needs_input` として記録し、成功に数えません（成功の判定は `verify()` だけです）。

`end_reason` は次のいずれかです。ホスト主導の `run_end` があれば終了コードが非 0 でも `run_end` です。フォールバック status（`shutdown` / `closed_by_page`）の場合は acpx の異常終了（`timeout` / `interrupted` / `permission_denied` / `acpx_error`）や `needs_input` を優先し、正常終了（exit 0 かつ質問終了でない）のときのみ `shutdown` / `closed_by_page` になります。また `runTask` 終了時は作業ディレクトリや管理サーバーを片付ける前に `waitForOpenMcpShutdown` で当該実行ディレクトリを参照する MCP プロセスの終了完了を短時間待ちます。

| `end_reason` | 意味 |
| --- | --- |
| `run_end` | ホスト主導で `run_end` まで完了（終了コードが非 0 でも） |
| `shutdown` | ホストが close せず MCP 終了時のフォールバックで `run_end` を記録（`verify()` は通常通り実行） |
| `closed_by_page` | セッションの全タブが自己 close し、フォールバック close が `verify()` なしで記録 |
| `timeout` | acpx の終了コード 3、または上限の 2 分後に batch が kill |
| `interrupted` | 終了コード 130 |
| `permission_denied` | 終了コード 5 |
| `acpx_error` | その他の非 0 |
| `wrapper_bypassed` | 終了コード 0 で期待する `run_end` がなく、ラッパー未経由の `.jsonl`（`do.jsonl` 等）が `WIZ_BROWSER_HOME/runs/` に書かれた（`WARNING:` と `untracked_logs` を記録） |
| `needs_input` | 上のとおり（質問で終わった実行） |
| `no_run_end` | 終了コード 0 で `run_end` も未追跡ログもなし |
| `launch_failed` | 起動に失敗 |

### 結果（`results.jsonl`）

結果は `DIR/results.jsonl` に 1 実行 1 行です（検証は出典によらず同じ `verify()` として数えます。`tasks/` は `verified`、WebArena は評価器の得点で `verified` は null。結果は `ok` / `ng` / `pending`（未判定）に統一します）。再実行すると行のある実行は飛ばします。

行のフィールド:

- `via`（`"mcp"`）・`verified`・`status`・`attempts`・`duration_ms`・`home`・`sessions`
- `acpx_version`、`adapter`、`adapter_pinned`、`agent_launch`、`agent_version`（agy・opencode のみ）、`agent_confirmed`、`batch_node_version`、`exit_code`、`stop_reason`
- `usage`（基本は acpx の `result.usage` そのまま。`pi` は `pi-acp` が返さないため `sessionRecord` が Pi のセッション `.jsonl` から応答ごとの usage を合算し `inputTokens`・`outputTokens`・`cachedReadTokens`・`cachedWriteTokens`・`thoughtTokens`・`totalTokens`（各応答の `totalTokens` 優先、無ければ `input`・`output`・`cacheRead`・`cacheWrite` の和）と `costTotal`（各応答の `cost.total` の和。Pi が書いた値をそのまま使い、通貨は換算しない）を記録。acpx が 0 を埋めた usage を返したときはセッションの値を使い、acpx の数値は残す。取れない・読めない場合は null）、`session_model`（Pi のセッションで最後に応答した `provider/model`。取れない場合は行に出ない）、`acp_session_id`、`acpx_log`（`DIR/acpx/TASK-N.ndjson`）、`acpx_error`、`end_reason`、`untracked_logs`（未追跡ログがある場合）、`isolation`

廃止したフィールド: `blocked`・`tokens`・`auto_answers`・`session_id`・`restarts`・`claude_version`・`opencode_version`・`launch`。

- `agent_confirmed` は、batch でタスクを実行したことのあるホスト（`claude`・`codex`）だけ true です。
- 過去の `results.jsonl`（2026-11 までの端末ペイン経由の実行）とは非互換なので、比較せず、新しい `--out` を使います。

`sessions` と `MULTI_SESSION`:

- `tasks/` の行には実行の `home` と、そのタスクの全セッション `sessions`（ログ、status、verified、操作数、`run_end` の有無。`run_end` のないセッションも含み、`--task` なしの `do` 等が書く `do.jsonl` / `adhoc.jsonl` は含まない）も記録します。`verified`・`status`・`attempts`・`log` の決め方は変わりません。
- バッチの終了時にすべての home を読み直して `sessions` を更新し、`MULTI_SESSION n/N` を表示します（N はセッションのログを1つ以上読めた実行、n はそのうちセッションが2つ以上の実行。読めない実行は `SESSIONS_UNCHECKED`）。
- セッションはバッチの終了後に始まることもあるので、`npm run batch-sessions -- DIR [DIR...]` で後から読み直せます（読むだけで書き換えません）。バッチがエラーで途中停止した場合は終了時の読み直しがないので、これを使います。
- セッションのログを読めない実行は `sessions` なしで記録し、未確認と数えます。

古い行と WebArena の行:

- `home` のない古い行はログのパスから home を決め、ログもなければ `homes/` に該当するタスクと回のフォルダが1つだけの場合に使い、それ以外は未確認と数えます。
- WebArena の行は数えません（ログが home ではなくバッチの出力フォルダの1ファイルへの追記のため）。

### isolation とガード

行の `isolation` は `{applied, not_applied}` で、各キーに説明文が入ります。

`claude`:

- `applied` は `env`、`cwd`、`wiz_browser_mcp`（`acpx --mcp-config` による研究ラッパー固定）、`user_settings`（acpx が設定源を project・local に固定）、`user_instructions`（`~/.claude/**` の `claudeMdExcludes`）、`skills_scope`（`.claude/skills` にスキルを置かない MCP のみ構成）、`auto_memory`、`guard`（ガード付きタスクのみ。実行 cwd の `.claude/settings.json` の `permissions.deny`。`--approve-all` 付きでも `Read` と `Bash(cat …)` を拒否することを実機で確認。フックは不要）、`bundled_skills`（lean のみ）です。
- このうち `user_settings`・`user_instructions`・`auto_memory` は実機で個別には確認していません（コードが渡す設定源と `claudeMdExcludes` の指定どおり、という記述です）。
- `not_applied` は `tools`（acpx から `--tools` を渡せない）、`permission_mode`（`--approve-all` で、ホストの auto ではない）、`ask_user_question`、`mcp`（他のユーザー設定 MCP サーバを遮断する `--strict-mcp-config` 相当なし）です。

`codex`・`agy`・`opencode`・`pi`:

- `applied` になるのは `env`・`cwd`・`wiz_browser_mcp`（ホストごとの研究ラッパー固定）で、`not_applied` には `user_settings`・`user_instructions`・`guard`・`skills_scope`・`tools`・`permission_mode`・`ask_user_question`・`mcp` が入ります。
- ただしガード付きタスク（`tasks/`・WebArena）では `agy`・`opencode`・`pi`・`codex` も `guard` を `applied` にします（batch が実行 cwd に書くファイルで渡す）。

guard の実装:

| ホスト | guard の渡し方 |
| --- | --- |
| `agy` | `.agents/hooks.json` の PreToolUse フック |
| `opencode` | `opencode.json` の `permission` |
| `pi` | `PI_ACP_PI_COMMAND` で読み込む拡張 |
| `codex` | `CODEX_CONFIG` の PreToolUse フック。codex は `agent-full-access`（OS サンドボックスなし）で動かすため、拒否は claude の deny より弱く既知の穴があります |

- 研究機で `agy`・`opencode`・`codex` は acpx 経由で実機確認、`pi` はローカルのダミーモデルでのみ確認しています（[一括検証の前提](batch-verification.md) の §3）。
- guard を実装していないホストでガード付きタスクを動かすと、開始時に `WARNING: <agent> cannot enforce the guard` を出します。

`--full` と profile:

- `--full` は claude の同梱スキルを残すだけの意味に縮みました。lean は「同梱スキルを無効にする」だけで、ツールの絞り込みと MCP の厳格化は acpx から渡せないため効きません（`isolation.not_applied` の `tools`・`mcp`）。
- そのため行と再実行の判定キーの `profile`（`lean` / `full`）は acpx 以前と同じ意味ではないので、新しい `--out` を使い、過去の結果と比べません。

前提と他のエージェント向けの未確認項目は[一括検証の前提](batch-verification.md)を参照してください。

### WebArena

- WebArena のタスクは `--repeat` を指定できません。出力フォルダはタスクごとに1つなので、別のモデルや構成の行がある `--out` もエラーにします（新しい `--out` を使います）。
- `WEBARENA_DATASET` と、解決した設定ファイルのパス（既定は同梱の `research/webarena/config.json`、`WEBARENA_CONFIG` で上書き）を各セッションに渡します。
- データセット・設定・他の実行記録の読み取りを拒否します。
- 最後に `eval` と `report` を実行します。

### Playbook 学習モード

```bash
node research/train-playbooks.ts --tasks hotel_filter,date_format --out runs/train-exp1 \
  [--playbooks-out research/playbooks] [--agent claude|codex|agy|opencode|pi] [--model MODEL] [--full] \
  [--max-oracle-retries 3] [--facts on|off] [--shared-browser] [--parallel N | --max-parallel N] [--serial ...] [--reset-serial]
```

- 1回目は答えなし・Playbook なしで実行し、`verify()` が `ok` ならログを蒸留します。保存する Playbook と、出力先にあるそのサイトの `_site.toml`（承認済みの `facts`）だけを渡して答えなしでもう一度実行し、 `verify()` が通ったときだけ保存します（`first_ok`）。確認が `ng`・例外の場合は保存せず、既存の Playbook を戻して `failed`（`validation_failed`／`validation_error`）として記録します。確認が `ng`（checkpoint の未達を含む）の場合は、1回目の実行から1回だけ学び直します。確認の実行が例外になった場合は学び直しません。
- `ng` の場合は正解条件・失敗根拠（`TaskSource.oracle()`）を埋め込んで再実行し、`ok` になれば蒸留と確認実行に加えてブラウザなしの振り返りターン（Stage 2、既定 `--facts on`）で`facts` の候補を抽出・サニタイズします（確認実行を通った場合に `oracle_ok` として保存）。候補は承認済み Playbook に書かず、`train-results.jsonl` の `fact_candidates` と標準出力に出します。確認実行にも渡しません。内容を確認した人が `<site>/_site.toml` の `facts` に書き写すと使われ、作り直しても残ります。再実行後も `ng` の場合は Playbook を作成せず `failed` として記録します（既存 Playbook は削除・上書きしません）。
- 設計と詳細は [Playbook 学習モードと Playbook 参照検証の設計](playbook-training-design.md) を参照してください。

## 進捗と結果を見る

### ダッシュボード

`npm run progress -- [--once] [--stall MIN]`（他のオプションなし。以前この形で表示していた1つの checkout の画面は、これに置き換わりました）は、マシン全体で1つの画面です。

表示するもの:

- 実行中の実行と順番待ちの件数（`Running tasks X　waiting Y`。X は実行中の実行数、Y は順番待ちの件数で、間は全角スペース）
- 実行中の batch（順番が来ているもの。`#番号 完了数/予定数 OK NG 未判定 名前` の1行目と、開始時刻・tool・model・browser の2行目。browser は batch の登録時に解決した通常の実行のブラウザ（`WIZ_BROWSER_ENGINE`、次に `browsers.json` の `default`、次に `auto`）で、一時的な headed ログインの Chrome や、ホストが1回の呼び出しで指定したブラウザは反映しません。実行中の実行の最後の step・経過時間・ログが止まっている時間（`--stall MIN`、既定 5）、待ちの件数）
- 直近1時間の batch を使わない実行（`$WIZ_BROWSER_HOME`、`~/.wiz-browser`、リポジトリの全 worktree を探します。順番待ちには数えません）
- 実行予定の batch（順番待ちの列の順に、終了した batch と同じ1行で。次のものから順に全部）
- 直近に終了した batch 5件
- 状態は1文字のアイコンでも表します（実行中のbatch: `▷` 順番が来てbeforeAllの実行中（サイトの起動など）、`▶` 実行中。実行予定と終了のbatchにはアイコンを付けません。実行結果: `✓` OK、`✕` NG、`…` 未判定）。件数の集計（OK/NGの数）はそのまま数えます

読むのは batch のデータベース、各 batch の `results.jsonl`、実行ログの step 番号と更新時刻、WebArena の `eval_result.json` の得点だけです。

- OK / NG / 未判定は出典によらない `verify()` の結果です（`tasks/` は `verified`、WebArena は評価器の得点。WebArena の未判定は batch の `eval` の後に解けます）。
- batch は自分の端末に表として出し、手で開いたものも数えます。
- 画面は、開いた checkout のコードで動きます。

限界: 順番待ちより前の版の batch は、出る場合も batch を使わない実行として出ます。`--out` のフォルダを消した batch の結果は表示できません。

### 直近の batch の OK/NG

`npm run batches -- [--last N]`（既定 10）は `--out` のフォルダごとに1行を新しい順に表示します（ID、名前、開始日時、ホストとモデル、件数、OK、NG、未判定、最新の起動の終わり方、フォルダ）。`npm run batches -- ID` は実行ごとの結果、`end_reason`、`status` を表示します。読むだけです。

- 同じ `--out` で `research/batch.ts` を起動し直すと行のない実行だけが走りますが、このスクリプトはそれらの起動を最新の ID の1件にまとめます。ダッシュボードは起動ごとに別の batch として表示します。
- 行はすべて数え（同じタスクと回の行が2つあるのは別のモデルか構成で実行したもので、実行ごとの行にそれを表示します）、行のない実行は1回だけ数えます。

### 実行の進捗を見る

別の端末で `npm run progress -- [--tasks LIST | --research N --webarena N | --total N] [--since WHEN] [--dir DIR]...` （これらのオプションを1つ以上指定）を実行すると、起動後（または `--since` 以降）に始まった `/wiz-browser-research` と `/wiz-browser-webarena-research` のランを一覧で表示します。上のダッシュボード（`npm run progress -- [--once] [--stall MIN]`）とは別の使い方です。

表示するもの:

- スキルごとの予定・完了・実行中・未開始
- `verify()` の結果（`tasks/` は `verified` が true のときだけ OK、WebArena は `eval_result.json` の score）を出典によらず統一して数えたもの（OK / NG / 未判定）
- OK でなかったランの種別
- 実行中のランごとに動いているか止まっていそうか
- 予定を渡したときは完了予定時刻

補足:

- `run_end` もセッションもないランは中断として数え、再実行は予定の枠を使いません。
- `--events` か `--log FILE` ではイベントを1行ずつ表示します。
- 読むのはセッション状態とそのロック、実行ログ、その得点だけです。
- `--dir` を省くと `$WIZ_BROWSER_HOME`、`~/.wiz-browser`、checkout を探します。
- ページ本文、値、verify() の evidence、正解は表示しません。
