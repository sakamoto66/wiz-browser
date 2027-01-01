# 一括検証の前提（acpx 経由）

`research/batch.ts` で `tasks/` の研究タスクを一括実行するときの前提と、ホストエージェント（claude・codex・agy・opencode・pi）を **acpx** で起動して同じ検証をするための仕様・制約をまとめる。使い方は [研究ツール](tools.md)、規則の正は [AGENTS.md](../../AGENTS.md)。

2026-12-12 時点。acpx 0.24.0 の実機調査（claude・agy・opencode）をもとにした仕様で、実装後の実機確認は §4 の未確認項目に残す。2026-11 までの端末ペイン経由の実行（対話 CLI の起動、`research/auto-answer.ts`、`blocked`）は廃止した。その `results.jsonl` とは項目が非互換なので、比較せず新しい `--out` を使う。

## 1. どのエージェントでも共通の前提

| 前提 | 現状 |
| --- | --- |
| 成功は `verify()` のみ（`DONE`・`status` は申告） | 満たす。`VERIFIED` は記録されたタスクセッションのいずれかで `verify()` が成功した run を数える。`RUN_CLEAN` はすべてのセッションが `done` かつ `verify()` 成功の場合だけ数える。なお `batch` 実行時の `WIZ_BROWSER_TASK` では、ホストへの `browser_session(close)` 応答から `verified` を隠し、ログの `run_end` にだけ記録する |
| 1 タスク 1 新規セッション | **複数セッションを記録する**。タスク達成とセッション全体の健全性を分け、追加セッションの成功で最初の結果行を上書きしない。並列数は `--parallel`（固定）か既定の自動調整（[tools.md](tools.md) の「並列と出力」）、`--serial` のタスクは最後に 1 件ずつ。batch はマシンで起動順に1つずつ実行する（限界は [tools.md](tools.md) の「順番待ち」）。並列数は行にないので、比較する回ではそろえる |
| `session: new`（使い捨てプロファイル） | 起動文で指定。実際の値（ログの `run_start.session`）は batch が照合しない。acpx は `exec`（保存セッションを作らない1ターン）で起動する |
| 質問・権限確認の扱い | 権限は `--approve-all` で全許可。質問に答える仕組みはない（固定文を送る追加ターンも実装しない）。`run_end` がなく、`end_turn` で止まり、最後の発言が `?` か `？` で終わる実行は `needs_input`（コードの判定。実機で質問を起こしていない）とし、成功に数えない。判定は `run_end` の有無で足り、最終判断は `verify()` |
| 失敗も記録し、自動再試行しない | 時間切れ（acpx の終了コード 3、または上限の 2 分後に batch が kill）・起動失敗も 1 行になる。ただし batch 自体が中断された実行は行が残らず、再実行でやり直される（セッション内の再計画は wiz-browser の試行上限に従う） |
| 変える変数は 1 つ。条件が違う回は比較しない | **commit・agent・playbooks 混在を強制**。DIR に HEAD と違う commit の行、異種 `agent` の行、`playbooks` / `playbooks_hash` の異なる行があれば停止し、開始時と各実行の直前に、実行に持ち込まれるファイル（`carried`：docs・tests・指示ファイル・`.env*`・`.claude/settings.local.json`・サイト記憶・`.wiz-browser/playbooks/`・`--playbooks off` 時の `research/playbooks/` などを除く）に未コミット変更や未追跡ファイルがあるか、実行の間に HEAD が動いても停止する。再実行で飛ばす判定は `agent`・`task`・`n`・`profile`・`model` で（acpx では `profile` の lean は「同梱スキル無効」だけで、旧と同じ意味ではない）、版や環境変数が違っても同じ DIR の行を流用するので、条件を変えたら新しい `--out` を使う |
| wiz-browser 自身のコードが直接呼び出し（`claude -p`・`codex exec`・`agy -p` など）と各社 SDK を使わない | **研究検証に限り acpx 経由を許可**（AGENTS.md）。ホストの認証方式（ログインか API キーか）は AI ツール側に一任し、wiz-browser は制御・検査・記録しない。子の環境は許可リスト方式（`*_API_KEY` 系は AI ツールが環境変数のキーで接続できるよう通す。ライセンスキー・トークン・呼び出し元のセッション印は渡さない。`TYPESAFE_API_KEY`・各ホストの設定フォルダ・プロキシ・システム変数は渡す）。配布する CLI とスキルは対象外 |
| ユーザー環境の差を持ち込まない | **エージェントごとに一部**。acpx のオプションと環境変数で可能な範囲だけ分け、残りは行の `isolation` に記録する（§2） |
| 項目を記録する | **一部**。下の表 |
| タスクのソースを読ませない | **ガード付きタスク（`tasks/`・WebArena）は claude・codex・agy・opencode・pi で機械的に拒否**。claude は実行 cwd の `.claude/settings.json` の `permissions.deny`（`--approve-all` 付きでも `Read` と `Bash(cat 期待値ファイル)` が拒否されることを実機で確認。`tasks/` では `Bash`・`WebFetch` も拒否。フックは不要）、agy は実行 cwd の `.agents/hooks.json` の PreToolUse フック、opencode は実行 cwd の `opencode.json` の `permission`、pi は拡張（`PI_ACP_PI_COMMAND` 経由の `-e`）、codex は `CODEX_CONFIG` の PreToolUse フック（OS サンドボックスではなくフックで拒否。サンドボックスは使えない：§3）。強制の仕組みと実機確認の範囲は §3 の「guard」。guard を実装していないホストを加えたときは、ガード付きタスクの開始時に `WARNING: <agent> cannot enforce the guard` を出す。実行 cwd はチェックアウトのコピー（`tests`・`docs`・`.git` などは含めないが、`tasks/` と `research/` は含む）のため、チェックアウト本体と実行 cwd 内の `tasks/`・`research/` の双方に対する読み取りとシェル参照を guard で拒否する |

### 記録する項目

`DIR/results.jsonl` の 1 行と、行の `log` が指す実行ログに分かれる。`log` とトップレベルの結果フィールドは、結果行を書いたセッションをそのまま保持する。`tasks/` の行は全セッションを `sessions`、実行の場所を `home` に持つ。論理タスクの `VERIFIED` はトップレベルまたはいずれかの記録セッションで `verify()` が成功したかを示す。`RUN_CLEAN` は全セッションで `run_end`・`status=done`・`verified=true` を要求し、未達のタスクは `RUN_NOT_CLEAN`、セッション記録が読めない run は `RUN_CLEAN_UNCHECKED` に分ける。生ログとトップレベルの結果は変更せず、`MULTI_SESSION n/N` と後からの読み直し（`research/batch-sessions.ts`）は [研究ツール](tools.md) を参照。

| 項目 | 場所と注意 |
| --- | --- |
| 結果 | `verified`、`attempts`（`run_end` がなければ null） |
| 時間 | `duration_ms`。acpx の起動から終了まで。順番待ちは含まない。上限は acpx の `--timeout` 20 分で、batch は 2 分後に kill する |
| ホストのトークン | `usage`（基本は acpx の `--format json` の終端 `result.usage` をそのまま。`pi` は `pi-acp` の応答に含まれないため `sessionRecord` がセッション `.jsonl` から応答ごとの usage を合算し `inputTokens`・`outputTokens`・`cachedReadTokens`・`cachedWriteTokens`・`thoughtTokens`・`totalTokens`（各応答の `totalTokens` 優先、無ければ `input + output + cacheRead + cacheWrite`）と `costTotal`（各応答の `cost.total` の和。Pi が書いた値をそのまま使い、通貨は換算しない）を記録。acpx が 0 を埋めた項目はセッションの正の値を上書きせず、セッション固有のキーは残す。取れない・読めない場合は null。`USAGE` 行に合計と取れなかった run 数）。claude は `inputTokens`・`outputTokens`・`cachedReadTokens`・`cachedWriteTokens`、agy と opencode は `inputTokens`・`outputTokens`・`thoughtTokens`（cache は 0 固定に見える）。区分がエージェントで違うので比較しない。codex・pi は未確認（pi はセッション `.jsonl` 集計をユニットテストで確認）。Jev の分は実行ログの `run_end.providers` |
| 構成・モデル | `via`（`"mcp"`）、`agent`（`claude` / `codex` / `agy` / `opencode` / `pi`）、`profile`、`model`、`session_model`。`model` は `[--model MODEL]` の指定値（または既定モデル）で、実際に応答したモデルではない。`session_model` は Pi のセッションで最後に応答した `provider/model`（取れない場合は行に出ない） |
| acpx | `acpx_version`（`research/batch/acpx.ts` の `ACPX_VERSION`＝0.24.0、開始時に `--version` で照合）、`adapter`・`adapter_pinned`（claude は 0.95.0、codex は `@agentclientprotocol/codex-acp@1.13.1` に固定、pi は範囲指定のまま。codex の固定は `--agent "npx -y …@1.13.1"` で実機確認）、`agent_launch`、`agent_version`（agy・opencode のみ）、`agent_confirmed`（batch でタスクを実行した実績があるホストだけ true）、`exit_code`（0・1・2・3=時間切れ・5=権限拒否・130）、`stop_reason`、`acp_session_id`、`acpx_log`（`DIR/acpx/TASK-N.ndjson`）、`acpx_error` |
| 分離 | `isolation` = `{applied, not_applied}`（§2）。エージェントごとに異なる |
| commit | `commit`（HEAD）。起動直前は実行に持ち込まれるファイル（`carried`）に未コミット変更・未追跡ファイルなし。実行中の変更は行になく、ログの `run_start.git.dirty` |
| 版 | Chrome の版は行になく、ログの `run_start.chrome`。`batch_node_version` は batch プロセスの Node |
| Jev のモデル | 行になく、ログの `call` の `model`（応答にあればその値）。既定の指定は `jev-1.16.0`（`TYPESAFE_MODEL` で変えられる） |
| 終了理由 | `end_reason`（`run_end`・`shutdown`・`closed_by_page`・`timeout`・`interrupted`・`permission_denied`・`acpx_error`・`wrapper_bypassed`・`needs_input`・`no_run_end`・`launch_failed`。意味は tools.md の表）、`untracked_logs`（ラッパー未経由の `.jsonl` がある場合）、`error`。`run_end` があれば終了コードが非 0 でも `run_end` |

起動前に失敗した行や `run_end` がない行は `log` が null で、ログ側の項目は取れないことがある。`blocked`・`tokens`・`auto_answers`・`session_id`・`restarts`・`claude_version`・`opencode_version`・`launch` は廃止した（権限は全許可、質問は `needs_input`）。

acpx の `--format json` の出力には、claude のアカウントのメールアドレスと組織名（`_auth/status_update`）が出る。保存・共有する前に除去し、`runs/` など git の無視対象に置く。コミットしない。

## 2. acpx での起動と分離

実行は `acpx --approve-all --format json --timeout <秒> --cwd <dir> <agent> exec "<起動文>"`。各実行の標準出力は `--out` 配下の実行ごとのログファイルに保存し、進捗は端末の表（`research/progress.ts`）に出す。

| 目的 | 指定・方法 | 確認 |
| --- | --- | --- |
| 版の固定 | `ACPX_VERSION`（0.24.0）を `npx -y acpx@0.24.0` で実行し、開始時に `--version` で照合。claude のアダプタは `--agent "npx -y @agentclientprotocol/claude-agent-acp@0.95.0"` で固定（`^0.95.0` の解決先は 0.95.0 のみ） | claude で実機確認 |
| エージェントの起動 | `claude`（上記）、`codex`=`--agent "npx -y @agentclientprotocol/codex-acp@1.13.1"`、`pi`=`pi`（アダプタは acpx 内蔵の範囲指定）、`agy`=`--agent "agy acp"`、`opencode`=`--agent "<which の絶対パス> acp"`。`acpx antigravity`・`acpx opencode` は動かない | claude は batch 経由で実機確認。agy・opencode は probe で起動のみ、batch 経由は**未実行**。codex は batch 経由で tasks/ 1件と WebArena 1件を実機確認（2026-12-12）。pi は**未確認** |
| 研究スキルの起動（MCP のみ） | `tasks/`・WebArena の起動文は MCP のみの汎用依頼（`Use wiz-browser. ...`）とし、実行用ディレクトリの `.claude/skills` / `.agents/skills` にスキルは置かない。`wiz-browser` MCP サーバはホストごとに研究ラッパー（`research/wiz-browser.ts mcp` / `research/webarena-wiz-browser.ts mcp`）へ固定する（`claude`・`agy`・`pi` は `acpx --mcp-config .wiz-browser-mcp.json`、`opencode` は `opencode.json` の `mcp.servers.wiz-browser`、`codex` は `CODEX_CONFIG` の `mcp_servers.wiz-browser` + `env_vars`）。ホストが渡す `goal` と `url` は上書きせず保持する。実行 cwd はチェックアウトのコピー（`AGENTS.md`・`CLAUDE.md`・`GEMINI.md`・`.mcp.json`・`mcp_config.json`・`tests`・`docs`・`state`・`runs`・`coverage`・`.git` を含めず、`node_modules` はリンク）。シンボリックリンクだと `node research/wiz-browser.ts` が動かないのでコピー | claude・opencode・codex・agy の ACP `session/new` で MCP 起動・環境変数継承・二重起動有無を検証済み（batch 全体の再実測は次段） |
| ユーザー設定・ユーザー指示 | acpx が設定源を project・local に固定。`~/.claude/**` は `claudeMdExcludes`。スキルは cwd の `.claude/skills` のみ。自動メモリは切る | claude で `applied`（コードの指定。個別の実機確認は**未実施**） |
| 環境変数 | 許可リスト方式で子に渡す。`*_API_KEY` 系は通す（ホストの認証は AI ツール側に一任）。キーの値はログ・結果行・isolation 欄に出さない（ログは、子に渡す `*_API_KEY` の値を `[secret:名前]` に置換し、ほかのキー形式の文字列を `[key]` に置換） | ユニットテストで確認 |
| guard | claude: 実行 cwd の `.claude/settings.json` の `permissions.deny`。agy・opencode・pi: 実行 cwd に置くファイルと環境変数（§3 の「guard」）。いずれもガード付きタスクのみ | claude で実機確認（`--approve-all` 付きでも `Read`・`Bash(cat …)` を拒否、フック不要）。agy・opencode は acpx 経由の実機で確認、pi は同じ経路をローカルのダミーモデルで確認（ログインした実セッションは未実施）。codex はフックの deny を acpx 経由の実セッションで確認、ガード付き WebArena（94）の batch 実行はフックが付いた状態で完走。ガード付きの設定の実セッションで、パスを直書きした cat・python・ファイル名を含む相対 cat（拒否）と対象外のファイル（読める）を確認（穴は §3） |
| 渡せないもの | `--setting-sources`、`--strict-mcp-config`、`--permission-mode`、`--tools`、`--session-id`、agy・opencode・pi の設定のうち guard 以外 | `isolation.not_applied`（`tools`・`permission_mode`・`ask_user_question`・`mcp`）に記録。`--full` は claude の同梱スキルを残すだけの意味に縮小 |
| 権限と質問 | `--approve-all`。claude は AskUserQuestion がなく本文で質問して `end_turn`、agy は `ask_question` を本文に出して `end_turn`、opencode は `question` が failed で `end_turn` | probe で確認（batch 経由は未実行）。codex は `--approve-all` で権限確認は出ず（full access で承認を求めない）、質問で止まることは**未確認**（`needs_extra_value` は質問せず verify() まで通った）。pi は未確認 |
| 時間切れ | acpx `--timeout 1200`（終了コード 3）。batch は 2 分後に kill | 短い `--timeout` で終了コード 3 を確認。ツール実行中の挙動と kill の実機は**未確認**（kill はユニットのみ） |
| トークン | 基本は終端 `result.usage` をそのまま `usage` に記録。`pi` は `pi-acp` が返さないため `sessionRecord` がセッション `.jsonl` から応答ごとの usage を合算（取れない・読めない場合は null） | claude・codex は batch 経由で確認（codex: totalTokens・inputTokens・cachedReadTokens・outputTokens・thoughtTokens）。agy・opencode は probe。pi はセッション `.jsonl` 集計を実装（ユニットテストで確認、実機は未確認） |
| 並列 | 子プロセスで `acpx exec` を同時に起動（並列数は tools.md の「並列と出力」） | claude の 3 並列を batch 経由で実機確認（衝突なし） |
| ログ | `--format json` を `DIR/acpx/TASK-N.ndjson` に保存。`_auth/status_update` 行を落とし、他のメールは `[email]` に置換。書き込み中は `.partial-PID` の名前で、行をまたいでもキーが残っていないことを確かめてから本来の名前にする。残っていれば消して、その実行の結果行に `error` を記録する（成否の数え方は `verify()` のまま）。中断した実行のログは残らない（強制終了で残った一時ファイルは、同じフォルダに次に書くときに消す）。stderr も同様。既存のログは `node research/redact-logs.ts [--apply] [DIR]` で調べる（今の環境変数のキーで照合するので、キーを作り直す前に実行する） | `_auth/status_update` 以外の行に組織名が出ないことは**未確認**（メールは正規表現で置換）。保存ログにメールがないことは確認 |
| 進捗 | run ごとにダッシュボードの表を端末に出す。ダッシュボードは自動で開かない（別端末で `npm run progress`） | コード |

`--out` はリポジトリ外か git の無視対象でなければ拒否する。実行に持ち込まれるファイルの未コミット変更・未追跡ファイルは拒否する（docs など持ち込まれないものは対象外）ので、専用の worktree から実行する。無視対象のファイルと、実行中に変えて戻したファイルは検出しない。

比較する回では `TYPESAFE_MODEL` で Jev のモデルを固定する。batch を起動するシェルで指定すると、各実行の wiz-browser に渡る（許可リストの対象）。実機では未確認なので、実行後に各ログの `call` の `model` を確かめる。モデルは行にも再実行の判定にも含まれないので、変えるときは新しい `--out` を使う。

## 3. エージェントごとの差

| エージェント | 起動 | usage | 質問 | 備考 |
| --- | --- | --- | --- | --- |
| claude | claude-agent-acp 0.95.0（固定） | 取れる（4 区分、cost あり） | AskUserQuestion なし。本文で質問して `end_turn` | 動作 |
| agy | `--agent "agy acp"` | 取れる（`thoughtTokens` あり） | `ask_question` を本文に出して `end_turn`。回答は待たない | 質問で止まれば `needs_input`。batch 経由は未実行。既定モデル `gemini-4-hydrogen`（下の注） |
| opencode | `--agent "<絶対パス> acp"` | 取れる（`thoughtTokens` あり、cost は 0） | `question` が failed、本文で報告して `end_turn` | batch 経由は未実行。モデルは依頼元セッションの選択（プロバイダの確認は未実施） |
| codex | `--agent "npx -y @agentclientprotocol/codex-acp@1.13.1"`（固定）。既定モデルは持たず、`--model` を渡さない | 取れる（`totalTokens`・`inputTokens`・`cachedReadTokens`・`outputTokens`・`thoughtTokens`） | **未確認**（質問を起こせていない） | 2026-12-12 に実機（ChatGPT ログイン）。`INITIAL_AGENT_MODE=agent-full-access` で起動し、guard は PreToolUse フック。tasks/ guest_add は `verify()` 1/1、WebArena 94 は run_end・eval 1/1（eval の得点）。結果行の `agent_confirmed` は true |
| pi | `acpx pi` | `pi-acp` は返さないため、`sessionRecord` がセッション `.jsonl` から応答ごとの usage を合算（`inputTokens`・`outputTokens`・`cachedReadTokens`・`cachedWriteTokens`・`thoughtTokens`・`totalTokens`・`costTotal`。取得・読込不能時は null。実機は未確認） | 未確認 | この機械では `~/.pi/agent/auth.json` が空で認証で停止 |

エージェントが違う結果は条件が複数違う（トークン区分、設定の分離の程度、ツール構成など）ため、1 変数の比較にはしない。

### guard（claude 以外）の調査（2026-12-12）

**旧方式（main = d577d7f）が実機で効いていたか。** claude と agy は `--settings` の `permissions.deny`（agy は `read_file(...)`・`command(regex:...)`、`research/batch/agents/agy.ts`）、pi は拡張 `pi-deny.ts`（`-e` で読み込み、パスを `WIZ_BROWSER_PI_DENY` で渡す）が WebArena の guard を強制していた。旧 docs は agy を「静的 / コード（実セッションでの拒否動作は未確認）」、WebArena 全般を「拒否する設定を渡すが、実セッションで未確認」と書いており、pi の guard の実機確認の記録は docs にない。旧テストはコマンドラインの文字列と `pi-deny.ts` の関数単体の確認だけ（`git log -S` で導入は agy が 230f673、pi が e9dd47f）。つまり**旧方式の agy・pi は「コードのみ」で、実機で効いた記録はない**。opencode は旧 `agents/opencode.ts` に deny の実装がなく（`.opencode/opencode.json` はスキルの指定だけ）、guard はなかった。

**acpx 側で渡せるもの（acpx 0.24.0 のソースと `--help`）。**

- `--permission-policy`（`autoApprove`・`autoDeny`・`escalate`・`defaultAction`）は、ACP の `session/request_permission` に付くツールの種別・名前・タイトルの先頭語としか照合しない（`findPolicyRule`・`permissionMatchTokens`）。パスもコマンドの中身も見ないので、「この期待値ファイルだけ読ませない」は書けない。権限確認が出ないツール呼び出しにも効かない。
- `--allowed-tools` は claude-agent-acp 向けの session オプションで、他のホストの設定にはならない。
- `--agent "COMMAND"` の文字列は空白で分割されて起動コマンドになるので、引数は足せる。ただし `agy acp` は `--settings` を受けない（実機: 使い方を表示して終了）。環境変数は acpx から子（アダプタ、その先のホスト）に引き継がれる。
- 各ホストの設定は、acpx の外の、ホスト自身の cwd 配下の設定読み込みで渡すのが実際に効いた経路になる。

**ホストごとのコードの置き場所。** ホスト固有の処理（起動引数、設定ファイルの生成、guard、isolation の文面、既定モデル、版の取得、`confirmed`、呼び出し元の判定、子に通す環境変数）は、`research/batch/agents/<tool>/`（`claude`・`codex`・`agy`・`opencode`・`pi`）に1ツール1フォルダで置く。アダプタは `index.ts`。共通の型は `types.ts` の `AgentAdapter` で、登録は `agents/index.ts` の1か所（`--agent` の選択肢、呼び出し元の判定順、既定のエージェント）。`acpx.ts`・`runner.ts`・`cli.ts`・`detect.ts` はホストの名前を知らず、アダプタに尋ねる。ホストが自分で実行する guard のスクリプトは、フックを持つホストのフォルダに `guard.ts` として置く（`agy`・`codex`・`pi`。別プロセスで動くので batch のコードを import せず、共通の判定 `agents/rules.ts` だけを読む。`claude`・`opencode` はフック本体がなく `index.ts` だけ）。ホストをまたぐ共通部は `agents/shared.ts` と `agents/rules.ts`。新しいホストは `agents/<tool>/index.ts` を足して `agents/index.ts` に登録する。

| エージェント | 渡し方 | 結果 | 出典・確認 |
| --- | --- | --- | --- |
| claude | cwd の `.claude/settings.json` の `permissions.deny` | **効く（実機で確認）** | core の実機（`--approve-all` 付き） |
| agy | cwd の `.agents/hooks.json` の PreToolUse フック（`agents/agy/guard.ts`）。ツール呼び出しの引数の文字列をパスとコマンドとして `rules.json` と照合し、`deny` を返す。フックの失敗は agy が通してしまうので、失敗時は自分で `deny` を返す | **効く（acpx 経由の実機で確認）**。`read_file` と `run_command`（`cat`）は deny、ガード外の `read_file` と `echo` は通った。`--approve-all` 付き | agy 1.5.27 に同梱の文書（Lifecycle Hooks: `<customization root>/.agents/hooks.json`、`decision: deny`）。`agy changelog`。許可の返し方は `ask`（`{}` を返すと許可すべき呼び出しも deny になるのを実機で確認、`allow` は通るが agy 側の判定を飛ばすので使わない） |
| opencode | cwd の `opencode.json` の `permission`（`read`・`bash`・`external_directory`。deny のみ） | **効く（acpx 経由の実機で確認）**。`read`・`bash`（`cat`）は deny、ガード外の `read`・`echo` は通った。フォルダ（`other_runs` など）の grep・glob は `external_directory` の deny で拒否 | opencode 2.4.5。`opencode debug config` で cwd の `opencode.json` が設定源に出ることを確認。公式 docs（Permissions） |
| pi | `PI_ACP_PI_COMMAND`（pi-acp が起動する pi のコマンド。pi-acp 0.0.33 のソース）に、`pi -e agents/pi/guard.ts` を実行する run 専用のスクリプトを指定。拡張が `tool_call` を `block` する | **効く見込み（ダミーモデルで実機確認、ログイン済みの実セッションは未確認）**。acpx → pi-acp → スクリプト → pi の経路で、`read`・`bash` が deny、ガード外は通った。モデルはローカルの OpenAI 互換のダミー（有料 API なし）で、ツール呼び出しだけを返す | pi 公式 docs（extensions の `tool_call` で `{ block: true }`、CLI の `-e` は project trust の前から読まれる）。この機械の pi は未ログインなので、実モデルでの確認は未実施 |
| codex | `CODEX_CONFIG`（JSON）の `hooks.PreToolUse`（matcher `.*`）で `agents/codex/guard.ts` を呼ぶ。codex はユーザー設定のフックを `hooks.state.<key>.trusted_hash` が一致するときだけ実行するので、batch が `codex app-server` の `hooks/list` で報告されるハッシュを run ごとに取って同じ JSON に入れる（取れなければ run は `launch_failed`）。`INITIAL_AGENT_MODE=agent-full-access` | フックの deny（`exit 2` と stderr の理由）をガード付きの設定で acpx 経由の実セッションで確認。ガード付き WebArena 94 は batch で完走 | 一次資料: codex の config 仕様（permission profile の `filesystem` の `deny`、`hooks`、`hooks.state`）と codex-acp 1.13.1 のソース。**OS サンドボックスの deny（permission profile）は実機で効いた（cat・python・ls・symlink・cp・glob を拒否）が使えない**: codex-acp は毎ターン `sandboxPolicy: workspaceWrite, networkAccess: false` を渡し（`CODEX_CONFIG` で上書き不可）、サンドボックス内では loopback の listen が EPERM になって wiz-browser（research web server・Chrome）が動かない。`full access` ではサンドボックスがなく、profile の deny は効かない。そのためフックで代える |

**agy の既定モデル。** `--model` は acpx 0.24.0 が `agy acp` のセッション作成（`session/new`）の応答の config option `model` の値だけと照合する（`gemini-4-neon`・`gemini-4-carbon`・`gemini-4-hydrogen`・`gemini-pro-orchestrator*`・`claude-opus-5-5`・`claude-sonnet-5-5`。acpx のソースの `assertRequestedModelSupported`）。`models.availableModels` にある推論量つきの ID（`gemini-4-hydrogen-low` など）はこの一覧になく、`ACP_MODEL_UNSUPPORTED` で拒否される。既定は `gemini-4-hydrogen`。Hydrogen は agy の Orchestrator が計画を渡して実行させるモデル（`agy changelog` 1.5.x）で、研究検証では速さと費用を優先して選んだ（3 系統の速さ・費用の実測比較はしていない）。推論量は別の config option（`thought_level`）で `--model` では指定できず、agy 自身の既定（`high`）になる。一覧は `agy acp` に `initialize` と `session/new` を送るだけで取れ、モデルの呼び出しは起きない（2026-12-12、agy 実機）。batch 経由の実行はこの ID では未実施。

**残る穴（claude 以外の 3 つ）。** これはパスとコマンドの文字列の照合で、攻撃を防ぐ仕組みではない。(1) シェルが別の形でパスを組み立てる読み方（`cd` してから相対で読む、親フォルダを再帰 grep するなど）は止めない。(2) opencode の grep ツールは、ガードのフォルダそのものを探す呼び出しは止まるが、答えのファイル自体や親フォルダを探す呼び出しは止まらない（opencode 2.4.5 で、deny したファイルの内容が grep の結果に出ることを確認）。(3) agy・pi は引数の中の文字列をまとめてパスとして調べる（フィールド名によらない）ので、claude や opencode より広く止まる（`eval_result.json` を `read` でも止める）。(4) 実行 cwd にコピーされた `research/` のコードは読める。

実機の確認に使ったのは、使い捨ての作業フォルダと、ガードに見立てたフォルダだけ。agy・opencode で最小の呼び出しを数回行った。

## 4. 未確認点

2026-12-12 の batch 経由の実機は claude のみ。

- pi の実機（この機械は未ログイン。コードと表だけ）。
- codex: 質問で止まるか（`needs_input`。`needs_extra_value` では質問が起きなかった）、スラッシュ起動（`/wiz-browser-research NAME`）を codex が展開したのか自分でスキルを探して読んだのか。
- agy・opencode は probe では `--agent` で起動できたが、**本実装（batch）経由のタスク実行は未実行**（行は `agent_confirmed=false`）。agy・opencode・pi でのスラッシュコマンドと、質問時の挙動の batch 経由の確認も未実施。
- `--timeout`（20 分）がツール実行中にどう働くか。batch の kill（上限 + 2 分、SIGTERM のあと残っていれば SIGKILL）、SIGINT・SIGTERM での後始末（実行の停止、作業ディレクトリの削除、終了コード 130・143）、アダプタの事前取得（並列で同時に取得しないため。失敗しても無視する）は、実プロセスでは未確認（ユニットのみ）。
- `needs_input` の判定（最後の発言が質問で終わる）は、実機で質問を起こしていない（ユニットのみ）。
- `HOME` / `CLAUDE_CONFIG_DIR` を分けた場合の認証の持ち越し（使っていない。分けない）。
- agy・opencode・pi の並列（codex は `--parallel 2` で tasks/ 2件が衝突なく verify() 2/2）。`--mcp-config` と `--strict-mcp-config`、`--allowed-tools` と `--tools` の同等性（使っていない）。
- 親の環境に `CLAUDE_CONFIG_DIR` 等が無い他ユーザーの環境、Windows。
- guard: pi は実モデルのログイン済み実セッションで未確認（ダミーモデルでのみ確認）。codex の拒否は OS サンドボックスではなくフックで、claude・agy と同種の「呼び出しの文字列を見る」拒否であり、強さは claude の `permissions.deny` と同等ではない（OS が止めるのではない）。**実機で通った穴**（2026-12-12、ガード付きの設定）: (1) `cd` して glob の相対名で `cat webarena-v*.json`（データセットの全文が読めた）、(2) 親ディレクトリへの `grep -r`（期待値ファイルの親）、(3) `ls ~/.wiz-browser/runs`（チルダ表記。**修正済み**：規則に `~` と `$HOME` の形を足し、ユニットテストあり。実機での再確認は未実施）。実機で止まった: 絶対パスの `cat`、Python の `open(絶対パス)`、`os.path.join` で組み立てたがファイル名を文字列に含む Python、`eval_result.json` の cat。未検証: パスを断片から組み立てる Python などの難読化。フックは Bash・apply_patch・MCP の呼び出しだけを見る。codex 以外も guard が効くが、opencode の grep でガードのファイル自体を探す呼び出しなどの穴が残る（§3）。agy・opencode の guard は batch（`runTask`）経由の WebArena 実行では未実行で、acpx 経由の最小の呼び出しだけで確認した。
- npx のキャッシュが無い環境での初回起動時間（約 14 秒）。ネットワークとホストの認証が必要。
- main の checkout からの実行、他の端末（初回通知、同期プラグイン）。
- 時間切れ後に残る Chrome と、batch を Ctrl-C で止めたあとの子プロセス（後始末は未実装）。
