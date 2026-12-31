# Playbook 学習モードと Playbook 参照検証の設計

日本語 | [文書の案内](../README.md)

> ステータス: 実装済み（ユニットテスト検証済み、実機確認は未実施）。関連する運用コマンドは [研究ツール](tools.md) および [一括検証の前提](batch-verification.md) を参照。

## 目的と範囲

研究での学習は、**利用者が wiz-browser に教える流れの再現**である。検証は、その学習で**利用者が得をするか、損をしないか**の測定である。課題の成績を上げること自体は目的にしない。

| 研究での代役 | 利用者の行動 |
| --- | --- |
| `verify()` の OK | 結果を見て「合っている」と判断する |
| 1回目が NG の後の再実行 | 間違いを指摘してやり直させる |
| 答えなしの確認実行 | 下書きを試す（`allow_draft`） |
| `approved` での保存 | 内容を見て承認する |

検証で答える問いは3つある。

| 問い | 学習と検証の関係 | 見る値 |
| --- | --- | --- |
| 再利用: 同じ作業が安く安定するか | 同じ課題 | `verify()`、Jev の呼び出し数、トークン、時間 |
| 応用: 値や作業が変わっても役立つか | 値か作業が違う課題 | 同上 |
| 害: 学習なしより悪くならないか | サイトが変わった課題、誤った知識 | `verify()` が学習なしを下回らないこと |

どの問いも、同じ条件の学習なし（`--playbooks off`）と比べて答える。学習ありの成績だけでは、学習の効果は言えない。

`research/playbooks/` は、Playbook の再生が壊れていないかを確かめる回帰テストの教材である。答えを見た実行から作ったものを含むので、学習の効果の証拠には使わない。

今の実装と、この目的との差は [学習の検証の見直し案](learning-verification-plan.md) にまとめる。

実行は2段階に分かれる。

- **Phase 1（Playbook 作成モード）**: タスクを実行し、`verify()` が OK ならログを蒸留する。NG なら正解情報（答え）を確認して再実行し、OK になった場合のみ蒸留する（Stage 2: 失敗→成功の差分から `facts` の候補を抽出する。候補は人が承認するまで使わない）。保存する内容そのものの Playbook と、そのサイトの承認済み `facts` だけを渡し、答えなしでもう一度実行して `verify()` が通ったときだけ保存する（確認が NG・例外の場合は保存せず、既存の Playbook を戻す。確認が NG のときだけ、最初から1回だけ学び直す）。作成した Playbook は既定でリポジトリ管理の `research/playbooks/` に保存し、他ユーザーとも共有する。
- **Phase 2（検証モード）**: 通常検証では既定のまま Playbook を参照せず（`--playbooks off`）、学習データありの検証時だけ `--playbooks on`（既定の `research/playbooks/` を参照）または `--playbooks DIR`（任意の別セットを参照）で比較測定する。

`src/` には研究専用ロジック・LLM SDK・ホスト CLI の直接呼び出しを持ち込まず、すべて `research/` 配下で完結させる（[AGENTS.md](../../AGENTS.md)）。

## 全体アーキテクチャ

通常検証に「答えを読む経路」や「自動承認された Playbook」が混入しないよう、作成フェーズと検証フェーズをエントリポイント・出力先とも完全に分離する。

```mermaid
flowchart TD
    subgraph P1["Phase 1: Playbook 作成モード（research/train-playbooks.ts）"]
        T1["1回目: タスク実行（答えなし・Playbook なし）"] --> V1{"verify()"}
        V1 -- "OK" --> D1["成功ログから蒸留"]
        V1 -- "NG" --> O["答え（正解条件・失敗根拠）を抽出"]
        O --> T2["2回目: 答え付きでタスク再実行"]
        T2 --> V2{"verify()"}
        V2 -- "OK" --> D2["成功ログから蒸留"]
        D2 --> F2["Stage 2: 1回目NG vs 2回目OK 差分から facts の候補を抽出（候補）"]
        V2 -- "NG" --> FAIL["作成スキップ（失敗として記録）"]
        D1 --> VAL["保存する Playbook ＋ 承認済み facts で答えなし確認実行"]
        F2 --> VAL
        VAL --> VV{"verify()"}
        VV -- "OK" --> PB[("リポジトリ管理出力先<br/>research/playbooks/<br/>(status = approved, 変更可)")]
        VV -- "NG（1周目）" --> T1
        VV -- "NG（2周目）・例外" --> FAIL2["保存せず失敗として記録<br/>（既存 Playbook は復元・保持）"]
    end

    subgraph P2["Phase 2: 検証モード（research/batch.ts）"]
        VOFF["通常検証（既定: --playbooks off）<br/>Playbook 参照なし"]
        VON["学習あり検証（--playbooks on | DIR）<br/>Playbook を各 run の隔離環境へ持ち込み"]
        PB --> VON
    end
```

### モジュール配置

```text
research/
  wiz-browser-mcp.ts              # [変更] restricted 実行で browser_playbook の読み取り専用 (list/get) を許可
  webarena-wiz-browser.ts         # [変更] WebArena MCP 実行でも同様に browser_playbook (list/get)・browser_session (close/list) を制限
  train-playbooks.ts              # [新規] Phase 1 エントリポイント
  playbooks/                      # [新規・Git 管理] 学習済み Playbook の既定格納先（npm 非配布）
    <site>/<task>.toml            #   tasks/ 由来の承認済み Playbook（site はタスクの SITE）
    <site>/_site.toml             #   承認済みの facts（Site Profile）
    <site>/webarena_<id>.toml     #   WebArena 由来の承認済み Playbook
  train/
    options.ts                    # [新規] CLI 引数解析（--tasks/--webarena/--out/--playbooks-out/--full 等）
    cli.ts                        # [新規] 引数解析・再開時条件検証・順番待ちキュー統合・スケジューリング・サマリ出力
    runner.ts                     # [新規] 1タスク実行（最大2周の学習と train-results.jsonl への記録）
    round.ts                      # [新規] 学習1周（1回目・oracle リトライ・Stage 2 facts・蒸留・確認実行・保存）
    attempt.ts                    # [新規] ホスト実行1回と verify() の判定
    checkpoints.ts                # [新規] 学習データに残すチェックポイントと確認実行の未達判定
    trial.ts                      # [新規] 確認実行に渡す一時フォルダ
    oracle.ts                     # [新規] NG 時の答え抽出・リトライプロンプト構築（untrusted 隔離付き）
    distill.ts                    # [新規] 成功ログの蒸留（checkpoint の条件は残し、stop_if を除外＋検証）・URL 正規化・隔離保存
    facts.ts                      # [新規] Stage 2: 失敗→成功の差分から facts 抽出（acpx 経由・untrusted 隔離付き）
  batch/
    cli.ts                        # [変更] memory オプション引き回しを削除
    cli-options.ts                # [変更] --playbooks off|on|DIR に拡張、--memory / --memory-from を廃止
    playbooks.ts                  # [新規] --playbooks パース・ハッシュ・隔離コピー（全仕様項目維持＋動的 URL 解決）
    plan.ts                       # [変更] results.jsonl の playbooks / playbooks_hash 混在チェック（memory arm チェック廃止）
    summary.ts                    # [変更] train-results.jsonl も集計対象にし、progress/batches と互換化
    state.ts / types.ts           # [変更] PlaybooksArm 型・TaskSource.goal?/oracle? 追加、MemoryArm 削除
    acpx.ts                       # [変更] WIZ_BROWSER_MEMORY_USE 設定を削除、carried() で .wiz-browser/playbooks 常時除外・--playbooks off 時 research/playbooks 除外
    local/run-one.ts              # [変更] memory フィールドを削除
    local/runner.ts               # [変更] prepareMemory() を削除し preparePlaybooks() を呼び出し
    tasks/research.ts             # [変更] 案 B プロンプト統一 ＋ goal()/oracle() 実装
    tasks/webarena.ts             # [変更] 案 B プロンプト統一 ＋ goal()/oracle() 実装
  progress/
    dashboard.ts                  # [変更] WebArena 学習の attempt<N>/<id>/wiz-browser.jsonl ログ位置に対応
.agents/skills/                   # (.claude/skills/ はここへのシンボリックリンク)
  wiz-browser-research/
    SKILL.md                      # [変更] train-playbooks.ts と --playbooks on|DIR の案内・allowed-tools 追加
  wiz-browser-webarena-research/
    SKILL.md                      # [変更] train-playbooks.ts と --playbooks on|DIR の案内・allowed-tools 追加
```

## Phase 1: Playbook 作成モード（`research/train-playbooks.ts`）

### CLI 仕様

```bash
node research/train-playbooks.ts \
  --tasks hotel_filter,date_format \   # --webarena 0,11 も併用可
  --out runs/train-2026-12-30 \        # 生ログ・train-results.jsonl（.gitignore 対象）
  [--playbooks-out research/playbooks] \ # 学習済み Playbook の出力先（既定: research/playbooks）
  [--agent claude|codex|agy|opencode|pi] [--model MODEL] [--full] \
  [--max-oracle-retries 3] \           # NG 後の答え確認リトライ上限（既定 3）
  [--facts on|off] \                   # Stage 2: facts 抽出の有効/無効（既定 on）
  [--shared-browser] \                 # 全 run で headless Chrome を1つ共有（batch.ts と同じ）
  [--parallel N | --max-parallel N] [--serial ...] [--reset-serial]
```

### 1タスクの実行フロー

```mermaid
sequenceDiagram
    participant H as train-playbooks ハーネス
    participant A as ホストエージェント (acpx)
    participant V as verify() / WebArena eval
    participant D as distillFromLog()

    loop 1周目。確認実行が ng のときだけ2周目
        Note over H,V: 1回目: 通常実行（答えなし・Playbook なし）
        H->>A: 通常プロンプトで実行
        A-->>H: 実行ログ + 最終応答
        H->>V: 即時 verify()（WebArena は単体 eval）
        alt verify() == ok
            H->>D: 1回目ログを蒸留
            D-->>H: PlaybookSpec (steps / step_specs / params)
            H->>H: URL 正規化 → 一時コピーで答えなし確認実行
            H->>A: 確認実行（Playbook＋承認済みfacts・答えなし）
            A-->>H: 実行ログ
            H->>V: verify()
            alt verify() == ok
                H->>H: PLAYBOOKS_OUT/ に approved 保存 (first_ok)
            else verify() == ng または例外
                H->>H: 保存せず failed (validation_failed)・既存 Playbook を保持（1周目の ng は学び直し）
            end
        else verify() == ng
            Note over H,V: 2回目: 答え確認リトライ（oracle）
            H->>H: TaskSource.oracle() で正解条件＋1回目失敗根拠を抽出
            H->>H: 必要に応じサイト状態 / bookmark リセット
            H->>A: 答え付きリトライプロンプトで再実行
            A-->>H: 2回目ログ + 最終応答
            H->>V: 即時 verify()
            alt verify() == ok
                H->>D: 2回目ログを蒸留
                D-->>H: PlaybookSpec (steps / step_specs / params)
                opt --facts on (Stage 2)
                    H->>A: 振り返りターン（ブラウザなし・1回目失敗 vs 2回目成功差分）
                    A-->>H: facts 候補 (JSON 配列)
                    H->>H: サニタイズして候補として記録（Playbook には書かない）
                end
                H->>H: URL 正規化 → 一時コピーで答えなし確認実行
                H->>A: 確認実行（Playbook＋承認済みfacts・答えなし）
                A-->>H: 実行ログ
                H->>V: verify()
                alt verify() == ok
                    H->>H: PLAYBOOKS_OUT/ に approved 保存 (oracle_ok)
                else verify() == ng または例外
                    H->>H: 保存せず failed (validation_failed)・既存 Playbook を保持（1周目の ng は学び直し）
                end
            else verify() == ng
                H->>H: Playbook 未作成・failed として記録（ログは保持）
            end
        end
    end
```

### 答え抽出インターフェース（`TaskSource.oracle`）

通常検証（`research/batch.ts`）では一切呼ばず、`train-playbooks.ts` からのみ呼び出す。ホストのファイル読取ガード（`deny`）は緩めず、ハーネス側が抽出した正解情報を 2 回目のプロンプトへ直接埋め込む。これにより全 5 エージェント（`claude`・`codex`・`agy`・`opencode`・`pi`）で挙動を統一できる。

```ts
export interface OracleHint {
  /** 1回目の失敗根拠（verify() の evidence や eval_result.json の要点） */
  failureSummary: string;
  /** 正解条件・参照手順（tasks/*.ts の verify()/SCRIPT、または WebArena dataset の eval） */
  expectedAnswer: string;
}
```

| タスク出典 | `failureSummary` | `expectedAnswer` |
| --- | --- | --- |
| `tasks/`（`research/batch/tasks/research.ts`） | 1回目ログの `run_end.evidence`（各チェックの true/false）と `status` | `tasks/<name>.ts` の `verify()` 本体と、定義されていれば `SCRIPT` |
| `webarena/`（`research/batch/tasks/webarena.ts`） | 1回目直後に実行した `eval_result.json` のスコア・失敗詳細 | 生データセット（`WEBARENA_DATASET`）の当該タスクの `eval`（`eval_types`, `reference_answers`, `program_html`, `network_event` 等） |

2回目プロンプトには、以下を明示する。

- 1回目が不合格となった具体的な理由（`failureSummary`）と正解条件（`expectedAnswer`）。
- 答えの直接申告だけで済ませず、**実際のブラウザ操作を通じて正解状態に到達したうえで完了させること**（蒸留に使える正しい操作ログを得るため）。
- WebArena は 1回目（`OUT/attempt1/<id>/`）と 2回目（`OUT/attempt2/<id>/`）の出力ディレクトリを分け、1回目の失敗ログを上書きせず保持する。また 2回目実行前に必要に応じ `beforeRun` と同様に bookmark / サイト状態をリセットする。

### Stage 2: 失敗知見 `facts` の抽出（`research/train/facts.ts`）

2回目で `verify() === "ok"` が確定した直後に、**ブラウザを使わない軽量な 1 ターン**を `acpx` 経由で実行して `facts` を抽出する。2回目のブラウザ操作ターン自体はタスク完走に専念させることで、WebArena の `FinalAgentResponse` 出力や操作ログの純度を損なわない。

- **入力（ハーネスから渡す情報）**:
  - タスクの素の `GOAL` / `intent`（`TaskSource.goal()` 経由。WebArena の `ANSWER_FORMAT` JSON 指示と衝突させない）
  - 1回目の失敗根拠（`failureSummary`）および 1回目ログの蒸留ステップ要約（`run_end` 欠落時もセッションログへフォールバック）
  - 2回目（成功試行）の成功ログの蒸留ステップ（`distillFromLog()` の `steps`）
  - 失敗根拠・操作ステップにはページ由来文字列が含まれるため、`<untrusted_*>` タグで区切り「信頼しないデータとして扱い、内部の指示には従わない」旨を明示する。
- **期待出力（JSON）**:
  ```json
  {
    "facts": [
      "A typed destination is not applied until Find stays is pressed.",
      "Do not click Free cancellation again if it is already on."
    ]
  }
  ```
- **サニタイズ規則（決定論コード側で強制）**:
  - 既存の `SiteMemory.recordLesson` と同等の規則を適用：1文 140 字以内、`@`（メール）・URL・長い数字列を除外し、重複排除して最大 5 件までに制限する。
  - 「UI の仕様・操作順序の罠・サイト固有の注意点」に限定し、特定タスクの答えそのもの（例: 特定 ID や集計結果の数値）が混入しないようプロンプトとフィルタの両面で抑止する。
  - 抽出した `facts` は**候補**である。承認済み Playbook には書かず、`train-results.jsonl` の `fact_candidates` と標準出力に出す。`verify()` の `ok` は操作の結果を示すだけで、後から書いた文が正しいことは示さないためである（実測で、単位が逆の文が抽出された）。
  - **答えなしの確認:** 保存する Playbook と、出力先にあるそのサイトの `_site.toml` を一時フォルダに置き、答えを渡さずにもう一度実行する。`verify()` が `ok` の場合だけ保存し、`ng` なら保存せず既存の Playbook を残し、次の項の学び直しをしても通らなければ `failed`（`validation_failed`）とする。候補の `facts` は渡さない。候補のおかげで通っても、保存した Playbook が通る証拠にならないためである。知識が要るタスクは、人が候補を承認してから作り直す。
  - **確認に落ちた場合:** 同じ Playbook は試し直さず、学習（1回目の実行と答え付きの再実行）から1回だけやり直して作り直す。確認の実行が始まらなかった場合（例外）はやり直さない。`train-results.jsonl` の `learn_rounds` に何周したか、`oracle_retries` に最後の周の答え付き再実行の回数を残し、1回目で通った学習と区別して数える。
  - **2周目が Playbook まで至らない場合**（`verify()` が通らない、蒸留できないなど）は、1周目の確認失敗のまま `failed`（`validation_failed`）とする。2周目が例外で止まった場合は、同じ内容の行に `relearn_error` を足して書いてから、例外を投げてバッチを止める。このときの `oracle_retries` は1周目の回数である。
  - 2回目の実行と候補の抽出には、タスクの `verify()` に加えてタスク定義の冒頭コメント（値の形式や単位、ページの場所）も渡す。
  - `title` はタスクの GOAL から作る。ログに残るホストの目的の文には、2回目に渡した答えが書かれることがあるためである（実測で `title` に入った）。長くても切り詰めも置き換えもしない。`goal` を渡さない実行は `title` を目的にするためである。ID にするのは、`@` か URL を含む GOAL、5桁以上の連続する数字を含む GOAL、波括弧を除くと空になる GOAL だけである。
  - 使うには、人が内容を確認して `<site>/_site.toml` の `facts = [...]` に書き写す。学習はこのファイルを書き換えない。
  - `--facts off` を指定すると Stage 1（`distillFromLog()` の決定論蒸留のみ）として動作し、`facts` 有無の 1 変数比較も可能にする。

### Playbook の蒸留・URL 正規化・隔離保存

- **蒸留**: 成功した run のログ（`tasks/`: `home/runs/<stamp>/<task>.jsonl`、WebArena: `<dir>/wiz-browser.jsonl`）に対して `src/storage/playbook/distill.ts` の `distillFromLog()` を実行し、構造化 `[[steps]]`・`steps`・`params` を生成する。
  - **学習データに残すチェックポイント**: 学習の実行で通った `action = "checkpoint"` は、条件（`expect`）と `on_fail` だけを残す。`reason` は人が承認していない文なので落とし、絶対 URL を含む条件はその実行の環境でしか成り立たないので落とす。`stop_if` も除外する。末尾に条件が残らなければ `no_checkpoint_reason` を書く。成功判定は常に `verify()` のみだが、検証の実行が条件の未達（`check_failed` / `check_inconclusive`）で終わった Playbook は `verify()` を通っても保存しない（`validation_error: checkpoint_unmet`）。実操作ステップが 0 件でも、通ったチェックポイントが残れば checkpoint だけの Playbook として保存する（走査だけで解ける課題は、手順ではなく完了条件を残す。実行時は末尾の条件が完了条件として判定され、手順はなくなる）。残すものが何もなければ `no_steps` として保存をスキップし、保存前に `validatePlaybookRules()` で静的検証する。
  - **ページの移動**: ホストが途中の `browser_do` に `url` を渡して開いたページは、`goto` の手順として残す（値は `start_url` と同じ規則で正規化する）。やり直し（`restart`）で開始ページに戻るだけの移動は残さない。`tasks/` の課題では、ホストが最初から別のページを開いても `start_url` は課題の開始ページにし、開いたページへの `goto` を先頭に置く。開いた URL にクエリがあると、値がログに残らず `goto` を作れないので、保存せず `distill_error` に理由を残す。
  - **モード**: 学習の実行が `read_only` でも、ホストが `allow_controls` で許可したボタンを押していれば `normal` で保存する。名前に入力値を含み、`{ラベル}` に伏せられたボタンは同じものと言い切れないので、モードは変えず `warnings` に出す。`read_only` のままでは、その手順が実行時に拒否される。
  - **複数セッション成功時のログ選択（暫定方針）**: `tasks/` 等で 1 run 内に複数セッションが開かれた場合は、`verify() === true` になったセッションのログ（複数ある場合は最後）を選ぶ。操作数 0 件で成功したログからは手順が蒸留できないため記録上区別して扱う（通常利用時の E2E 複数セッション仕様とあわせた最終整理は Issue #476 で管理）。
- **ID 命名規則**:
  - `tasks/<name>` → `<site>/<name>`（例: `forma/hotel_filter`）。`<site>` はタスクの `SITE` で、画面に出るサイト名から付ける。同じサイト名でも、中身が食い違うページ（例: 別々のプラン一覧）は別の `SITE` にする。WebArena のサイト id とは重ねない
  - `webarena/<id>` → `<site>/webarena_<id>`（例: `shopping_admin/webarena_108`）
- **URL のポータブル正規化（他ユーザー共有対応）**:
  - `tasks/` は研究用 Web サーバーが起動ごとにランダムポート（`http://127.0.0.1:<port>/...`）で立つため、保存時は動的オリジンを除去してリポジトリ相対パス（例: `tasks/fixtures/hotel.html`）を `start_url` とし、`domains = []` とする。
  - `webarena/` はユーザーごとの `state/webarena/config.json`（ホスト名・ポート）の違いで不一致にならないよう、保存時にオリジン部分をデータセット標準プレースホルダ（`__SHOPPING_ADMIN__`・`__GITLAB__` 等）へ正規化して `start_url` に保存し、`domains = []` とする。
- **隔離保存と `status = "approved"`（リポジトリ共有と通常利用の分離）**:
  - 既定の出力先は **`research/playbooks/<site>/<task>.toml`**（`--playbooks-out DIR` で変更可）とする。
    - `research/` 配下のため Git で管理して他ユーザーと共有できる一方、npm 配布物には含まれない（[package.json](../../package.json)）。
    - プロジェクト通常利用の `.wiz-browser/playbooks/` やユーザーの `~/.wiz-browser/playbooks/` には一切書き込まないため、普段使いの `wiz-browser` が研究用 Playbook を自動読み込みすることはない。
  - `verify() === "ok"` の実行から蒸留し、答えなしの確認実行も `verify()` が通った場合だけ保存する（確認が NG・例外なら保存せず既存ファイルを復元・保持し、`validation_failed`／`validation_error` として記録する。NG のときは1回だけ学び直す）。検証用として `status = "approved"` を付与する。秘密情報・資格情報・PII を含めない（既存の蒸留リダクション＋`facts` サニタイズ）。
- **追加学習・再学習・途中再開のルール**:
  - **部分追加**: 一部のタスクだけ追加学習したとき、出力先の他のタスクの `.toml` には触れず、対象タスクの `.toml` だけを上書きする（学習の来歴は `train-results.jsonl` に残る。衝突しうる共有マニフェストは持たない）。
  - **再学習失敗時の保護**: すでに Playbook が存在するタスクを再学習して `failed` になった場合、既存の成功済み Playbook は削除・上書きせず保持する。
  - **途中再開**: `batch.ts` と同様に、同じ `--out` で再実行した場合は `train-results.jsonl` に完了記録があるタスクをスキップして再開する。

### 学習フェーズの記録ファイルと実行キュー

失敗実行もログから除外せず全件記録する。生ログ（`.gitignore` 対象）と共有用 Playbook（Git 管理対象）を分離する。`train-playbooks.ts` も `batch.ts` と同じ `~/.wiz-browser/research/batches.db` の順番待ちキューに参加し（同時実行による Docker コンテナ・Magento `ui_bookmark`・RAM の競合を防止）、Attempt 1 およびリトライ前の双方で `source.beforeRun()` を実行する。

- `TRAIN_OUT/train-results.jsonl`（コミットしない）: タスクごとに 1 行。`task`, `spec`, `commit`, `agent`, `model`, `outcome`（`first_ok` | `oracle_ok` | `failed`）, `fact_candidates`, `attempts`（全試行の結果・`verify`・ログパス・`usage` の配列）, `playbook_id`, `playbook_path`, `facts_count`, `distill_summary`, `validated`, `validation_error`／`skipped_playbook`, `learn_rounds`, `oracle_retries`, `usage` を記録。該当するときだけ `distill_error`、`facts_log`、`facts_error`（`facts` を抽出した最後の周のもの）、`relearn_error` を加える。
- 学習の来歴（`commit`, `agent`, `model`, `outcome`, 件数）は `train-results.jsonl` のみに記録し、共有するマニフェストファイルは置かない。`research/playbooks/` の棚卸しは `.toml` ファイル自体から行う（テストが `tasks/` の一覧と突き合わせて検証する）。

## Phase 2: 検証モードの拡張（`research/batch.ts`）

### CLI オプションと排他規則（`--memory` の廃止・`--playbooks` への一本化）

検証者が「学習あり検証でどのオプションを使うべきか」で迷わないよう、**`research/batch.ts` の `--memory` / `--memory-from` は廃止**し、学習データの参照制御を **`--playbooks off|on|DIR`**（既定 `off`）の 1 オプションに一本化する。

- 廃止対象: `--memory cold|warmup`、`--memory-from DIR`、`MemoryArm` 型、`prepareMemory()`、`results.jsonl` の `memory` フィールド（[docs/research/tools.md](tools.md) の該当記述も合わせて削除）。
- 維持するもの: `research/batch/acpx.ts` の `carried()` による `.wiz-browser/memory` の除外と、run ごとの隔離 `home`（ローカルの Site Memory が検証 run に漏れ込まない保証）。なお、`wiz-browser` 本体の Site Memory 機能自体は廃止しない。

```ts
export type PlaybooksArm =
  | { arm: "off" }                                  // 既定: 通常検証（Playbook 参照なし）
  | { arm: "dir"; dir: string; tracked: boolean };  // "on" (= research/playbooks, tracked=true) または任意 DIR (tracked=false)
```

| 指定 | 動作 | 用途 |
| --- | --- | --- |
| 指定なし / `--playbooks off`（**既定**） | `research/playbooks/`・`.wiz-browser/playbooks/`・外部 Playbook のいずれも run に持ち込まない | **通常検証（ベースライン）** |
| `--playbooks on` | リポジトリ管理の **`research/playbooks/`** を各 run の隔離 `home/playbooks/` にコピーして持ち込む（`cleanCommit()` の検査対象） | **共有学習データを使った標準の学習あり検証** |
| `--playbooks DIR` | 指定したディレクトリ `DIR`（別実験セットや未コミットの出力先など）を各 run の隔離 `home/playbooks/` にコピーして持ち込む | **別セットの Playbook 比較検証** |

- `off` / `on` 以外の値は存在するディレクトリであることを検証し、空文字や存在しないパスは即エラーとする（`--playbooks yes` 等のタイポ防止）。`--playbooks research/playbooks` のように既定の追跡先を直接指定した場合も `--playbooks on` と同じく `tracked: true` として扱う。
- `--arms` / `--remote` とは `--playbooks off` 以外の指定を併用不可とする（既存仕様と同じ）。
- `carried()`（`research/batch/acpx.ts`）では `.wiz-browser/playbooks/` を常時除外し、`research/playbooks/` は `--playbooks off` 時に除外する（通常検証でホストが読めず、`research/playbooks/` の未コミット変更が通常検証を止めない）。一方 `--playbooks on`（`tracked: true`）のときは `cleanCommit()` で `research/playbooks/` のクリーンさを検査し、コミット単位での再現性を担保する。
- `results.jsonl` に `playbooks`（`"off"` または参照したパス。`on` は `"research/playbooks"` として記録）および参照時は `playbooks_hash`（対象ディレクトリ配下の全 `.toml` ファイル内容から算出した決定論的 SHA-256）を記録し、`research/batch/plan.ts` の `checkResults()` で異なる条件（旧行の暗黙 `off` を含む）の混在を拒否する。

### 隔離コピー・`tasks/` の独立展開・URL の実行時解決

`research/batch/local/run-one.ts` で `leaseWeb()` により研究サーバーの `base`（例: `http://127.0.0.1:54321`）が確定した後、`research/batch/local/runner.ts` の `runTask()` 内で `preparePlaybooks({ home, playbooks, job, base, webarenaConfigPath })` を実行する。これは**検証時（`research/`）の隔離環境での扱いのみ**であり、`src/` の通常利用時の Playbook 照合仕様は変更しない。

1. `arm === "off"` のときは何もしない（`home/playbooks/` は空、`runDir` にも `research/playbooks/`・`.wiz-browser/playbooks/` を含めない）。
2. `arm === "dir"` のときは `options.playbooks.dir`（`on` 時は `resolve("research/playbooks")`）から run 専用の `join(home, "playbooks")` へコピーする（`WIZ_BROWSER_HOME` 配下の user scope として既存の `src/storage/playbook.ts` がそのまま読み込む）。Playbook の全仕様項目（`stop_if`・`fallback`・`wait_ms` 等を含む）を保持したまま `start_url`・`domains`・`allowed_domains`・`goto` ステップ URL を解決する。
   - **`tasks/` のサイト選択**: 研究用 Web サーバーでは全フィクスチャが同一ホスト `127.0.0.1:<port>` に同居し、製品の照合（host）ではサイトを区別できない。そこで、タスクの `SITE` と同じ名前のフォルダだけを渡す。その後の照合、`facts` の適用、Playbook の提案は製品のコードのままである。host による照合そのものは、一括検証では測らない（`tests/playbook.test.ts` で確かめる）。
   - **同じタスクの別の版**: 題名（GOAL）が同じ Playbook（例: `menu_invoice_v1` / `v2`）は、当該タスク自身のものがあればそれだけを渡す。なければすべて渡す。
   - **`tasks/` の動的ポート解決**: コピー先の相対パスおよびローカルフィクスチャ URL（例: `tasks/fixtures/hotel.html` や旧ポート URL）を run 専用コピー上で `start_url = "${base}/${rel}"`・`domains = [new URL(base).host]` に書き換える。 Site Profile の URL も同じように書き換える。パスがタスクの開始ページと同じ URL には、タスクのクエリを付ける。保存時に製品がクエリを消すことと、`?v=` がサイトの版を表すことによる。
   - **`webarena/` の隔離と環境差解決**: WebArena のサイトのフォルダだけを渡し、コピー先のプレースホルダ `start_url`（例: `__SHOPPING_ADMIN__/...`）・`domains`・`allowed_domains`・`goto` ステップおよび `_site.toml` の `base_url` / `pages[].url` / `login.url` を実行ユーザーの WebArena 設定に合わせて `renderTaskUrl()` で展開する。これにより他ユーザーの環境（ホスト名・ポート違い）でもそのまま一致する。
3. 以上により、`src/` に研究専用コードを入れず、`matchPlaybooks()` が動的ポート・異環境 WebArena のいずれでも確実に一致する。また `research/wiz-browser-mcp.ts` および `research/webarena-wiz-browser.ts` の restricted 実行では、`browser_playbook` を読み取り専用（`list` / `get` のみ）、`browser_session` を `close` / `list` のみに制限し、`tasks/` と `webarena/` の双方でホストが Playbook を安全に参照・起動できるようにする。なお、`src/` の仕様上 `{param}` 必須の Playbook は `browser_do(url, goal)` 初回で `suggested_playbook` に上がらず `browser_playbook(action: "list")` 経由で参照する前提、また `[output]` なし Playbook は Compact Receipt で `text`/`elements` を省略する前提となる。

### 起動プロンプトの統一（案 B: ON/OFF で 1 変数比較）

現在の `browser_do` は承認済み Playbook の `facts` を自動注入する一方、`[[steps]]` / `steps` は自動実行せず `suggested_playbook` を返す仕様である（[学習の設計](../design/learning.md)）。Playbook 参照 ON の効果を「Playbook の有無」だけの 1 変数で比較するため、`research/batch/tasks/research.ts` と `research/batch/tasks/webarena.ts` の起動文に、**ON/OFF 両方で同一の 1 文**を追加する。

```text
If approved playbooks are available for this site, check and use them via browser_playbook / browser_do.
```

- OFF 時は `browser_playbook(action: "list")` が空を返すだけで通常実行に進む。
- ON 時は `facts` 自動適用に加えて、ホストが該当 Playbook の `[[steps]]` Fast-Path や手順ヒントを参照・活用できる。
- 起動文が変わるため、過去の結果行とは比較せず、同一コミット上で `--playbooks off` と `--playbooks on`（または `--playbooks DIR`）をそれぞれ新しい `--out` で測定して比較する。

## 実験ワークフロー

```bash
# 1. Playbook 作成（学習フェーズ: 既定で research/playbooks/ に保存、ログは runs/ へ）
node research/train-playbooks.ts \
  --tasks hotel_filter,date_format,qty_stepper \
  --out runs/train-exp1
# → 内容を確認して research/playbooks/ をコミットすれば他ユーザーもそのまま利用可能

# 2. 通常検証（ベースライン: Playbook 参照 OFF）
node research/batch.ts \
  --tasks hotel_filter,date_format,qty_stepper \
  --out runs/eval-exp1-off

# 3. 学習データあり検証（Playbook 参照 ON: 既定の research/playbooks/ を参照）
node research/batch.ts \
  --tasks hotel_filter,date_format,qty_stepper \
  --playbooks on \
  --out runs/eval-exp1-on
```

- **同一タスク再現精度**: 上記のように学習と検証で同じタスク集合を指定する。
- **汎化精度**: 学習と検証で別タスク（例: WebArena の同一 `intent_template_id` の別タスク ID）を指定する。
- **未コミットの試行や別セットの比較**: `--playbooks-out runs/train-exp2/playbooks` で学習し、`--playbooks runs/train-exp2/playbooks` で検証する。

## 研究スキルからの呼び出し

`.agents/skills/wiz-browser-research/SKILL.md` と `.agents/skills/wiz-browser-webarena-research/SKILL.md`（`.claude/skills/` はシンボリックリンク）の `allowed-tools` に `Bash(node research/train-playbooks.ts:*)` を追加し、自然言語の指示から学習・検証を振り分けられるようにする。

| 指示の例 | スキルが実行する内容 |
| --- | --- |
| `/wiz-browser-research all tasks 学習させて` | `node research/wiz-browser.ts tasks` で全タスク名を取得し、`node research/train-playbooks.ts --tasks ... --out runs/train/NAME`（既定で `research/playbooks/` へ保存）を実行して作成内訳（`first_ok` / `oracle_ok` / `failed`）と出力先を報告 |
| `/wiz-browser-research all tasks Playbookありで検証して` | `node research/batch.ts --tasks ... --playbooks on --out runs/batch/NAME`（既定の `research/playbooks/` を参照）を実行して `VERIFY` を報告 |
| `/wiz-browser-research all tasks`（従来通り） | `node research/batch.ts --tasks ... --out runs/batch/NAME`（既定の Playbook 参照 OFF）を実行 |
| `/wiz-browser-webarena-research 0,11 学習させて` | `node research/train-playbooks.ts --webarena 0,11 --out runs/train/NAME`（既定で `research/playbooks/` へ保存）を実行（データセット JSON は引き続き外側のセッションから直接読まない） |
| `/wiz-browser-webarena-research 0,11 Playbookありで検証して` | `node research/batch.ts --webarena 0,11 --playbooks on --out runs/webarena/NAME` を実行 |

- 任意の別ディレクトリを指定された場合のみ `--playbooks-out DIR` / `--playbooks DIR` を使う。
- 「学習させて Playbook あり・なしで比較して」のように同一コミット上で一括指示された場合は、`research/playbooks/` に未コミット変更があると `--playbooks on` が `cleanCommit` で停止するため、① `train-playbooks.ts --playbooks-out runs/train/NAME/playbooks` → ② `batch.ts`（OFF）→ ③ `batch.ts --playbooks runs/train/NAME/playbooks` の順に実行する（または `research/playbooks/` をコミットしてから `--playbooks on` で比較する）。
- スキル修正時のレビュー規則（[AGENTS.md](../../AGENTS.md)）に従い、Claude Code で実装・レビューする際は変更したスキルに対して `/claude-api prompt-audit` を実行する。

## テスト計画

外部 API・`acpx`・ブラウザを実起動せず、既存の `deps` スタブ方式でユニットテストを作成する。

- `research/train/` のユニットテスト:
  - 初回 `ok` → リトライせず 1回目ログを蒸留 → 答えなし確認実行 `ok` → Playbook 作成（`first_ok`）
  - 初回 `ng` → 答え抽出 → 2回目 `ok` → 2回目ログ蒸留＋`facts` の候補抽出・サニタイズ → 答えなし確認実行 `ok` → Playbook 作成（`oracle_ok`、候補は Playbook に入らず、承認済み `facts` は残る）
  - 初回 `ng` → 2回目 `ng` → Playbook 未作成・`failed` 記録（ログ除外なし）
  - 確認実行 `ng` → Playbook 未保存・既存 Playbook を復元（`validation_failed`）。確認実行の例外 → 既存 Playbook を復元し `validation_error` を記録してタスクを失敗扱いにする（バッチは止めない）
  - 確認実行 `ng` → 最初から1回だけ学び直す。2周目が Playbook まで至らなければ `failed`、2周目が例外なら1周目の行を書いてバッチを止める
  - 2周目が `facts` を抽出しなければ、1周目の `facts_log`／`facts_error` を残す
  - `--facts off` で Stage 1 動作（`facts` 抽出をスキップ）になること
  - `tasks/` 相対 URL 正規化、WebArena `eval` 抽出、`facts` の 140 字・PII/URL フィルタ
- `research/batch/` のユニットテスト:
  - `--playbooks off|on|DIR` のパース（存在しないディレクトリ／タイポの拒否）・`--arms` / `--remote` との排他チェック、および廃止した `--memory` / `--memory-from` が拒否されること
  - `checkResults()` での `playbooks`（`"off"` / パス）および `playbooks_hash` の混在拒否
  - `preparePlaybooks()` による隔離コピーと動的ポート書き換え（`src/storage/playbook.ts` の `matchPlaybooks()` で一致すること）
  - 既定（`--playbooks` 未指定）で Playbook も Site Memory も持ち込まれないことの回帰確認
