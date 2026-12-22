# ブラウザの定義と接続の設計

日本語 | [文書の案内](../README.md)

## 目的と範囲

ブラウザごとの専用コードを増やさず、`browsers.json` の定義だけで、手元のブラウザもクラウドのブラウザも使えるようにする。

この文書は、定義の型、起動、CDP 接続、移動先の制限の設計を扱う。書ける項目とブラウザごとの設定例は [ブラウザのリファレンス](../reference/browsers.ja.md) を参照。

## 設計（今の実装）

### 定義

型は `local`（コマンドを起動して接続）と `remote`（外のサービスに接続）の2つ。

```mermaid
flowchart TD
    B["内蔵の定義<br/>assets/browsers.json"] --> M["名前で重ねる<br/>src/engines/config.ts"]
    U["~/.wiz-browser/browsers.json"] --> M
    P["プロジェクトの .wiz-browser/browsers.json"] --> M
    M --> C["使うブラウザを1つ選ぶ<br/>src/engines/index.ts"]
    C -->|local| L["コマンドを起動し<br/>CDP の接続先を待つ"]
    C -->|remote| R["接続先へつなぐ<br/>必要ならセッションを作る"]
    L --> A["connectOverCDP で接続<br/>src/engines/attach.ts"]
    R --> A
```

- 後の定義が優先される。同名の定義は全体を置き換える。`ref` を書いた定義は、内蔵の定義を元にして、書いたキーを置き換え、`args` と `env` を足す。
- 内蔵の `chrome`、`headless-shell`、`chrome:windows` も、同じ形の `local` 定義で、利用者の定義と同じ経路で起動する。
- Windows 側のブラウザは `download_dir` に書けないため、データのフォルダ内に保存させ、完了したファイルを移す（`DownloadTracker.stage`）。
- `remote` は定義の `remote_tmp_dir` に保存させ、完了したファイルを CDP で読み戻す（`src/browser/read-file.ts`）。読み戻しは、ページの隔離ワールドに作って文書につながない file input で行い、ページのスクリプトからは見えない。並行セッションは自分のコンテキストを指定して保存先を設定する。
- セッションの状態には、`${VAR}` を展開する前の定義を保存する。展開した値は、状態、ログ、セッション用プロセスの引数に書かない。

### 接続

- 接続は、MCP サーバーの子プロセス（`src/mcp/worker.ts`）が持ち、ツールの呼び出しをまたいで保つ。
- 読み込まれないタブが接続を止めるときは、CDP でそのタブを閉じて、つなぎ直す。内蔵、`local`、`remote` で共通。
- 同じタブの通知を二重に送るブラウザには、重複を除く中継を挟む（`dedupe_targets`、`src/ipc/cdp-relay.ts`）。
- `local` のアップロードは、ファイルのパスを渡す。Windows 側のブラウザは WSL のパスを読めないので、中身を送る。
- HAR は、セッションの接続で Playwright の `tracing.startHar` を使って記録する。

### 移動先の制限

`allow_domains` の外へのページ移動は、CDP の `Fetch` で止める。ブラウザ全体と、各タブのセッションの両方に掛ける（`src/browser/request-guard.ts`）。

| ブラウザの違い | 対応 |
| --- | --- |
| Obscura は、全体への指定を受け付けるが止めない | タブ単位の指定も残す |
| Lightpanda は、タブより先に全体へ掛けると失敗する | タブのセッションを作ってから掛ける |
| Lightpanda は、制限中にタブを切り離してから閉じると異常終了する | 制限中のタブは切り離さずに閉じる |

利用者の定義では、`allowed_domains: true` を書いたときだけ使える。`doctor --browser` が、リダイレクトと新しいタブの移動を実際に試す。

### Windows の Chrome

WSL から Windows の Chrome を使うときは、`{port}` を 0 にし、Chrome が `DevToolsActivePort` に書いた番号を読む。WSL 側で空きを確かめた番号は、Windows 側の Chrome が使えなかった（3回中3回）。開始 URL の `file:` は、Windows から見えるパスに変える。

### 確認

`doctor` は定義を検査し、`doctor --browser NAME` は、起動、観測、クリック、タブ、停止までを Jev なしで試す。`local` では、ファイル、ダウンロード、HAR も試す。できない機能があっても、基本の操作ができれば警告にとどめる。

## 設計の判断

| 判断 | 理由 | 採らなかった案 |
| --- | --- | --- |
| 型は `local` と `remote` の2つ | 利用者が選ぶのは「手元で起動するか、外につなぐか」だけ。Chrome 固有の違いは `ref` で表せる | Chrome 専用の型を加えた3つ |
| 起動はコマンドを実行し、CDP でつなぐ | Playwright の `launch` は Chrome 用の引数を付けるため、Lightpanda と Obscura を起動できない | Playwright で起動する |
| クラウドは HTTP の宣言で作成と削除を書く | 定義から任意のコードを実行しない | プラグインのコードを読み込む |
| 接続を子プロセスで持つ | Playwright 内部の assert で、プロセスごと落ちることがある。サーバーで持つと、サーバーが終了し、ブラウザも残る | サーバーが直接つなぐ、ブラウザごとの daemon |
| 制限は CDP の `Fetch` で掛ける | Playwright の `route` はリダイレクトを見落とし、`request` イベントでは止められない | `route`、検知だけ |
| HAR を操作と同じ接続で記録する | Lightpanda と Obscura では、2本目の接続からページが見えない | 記録用の接続を別に張る |
| 使える機能を宣言させない | 宣言が実際と食い違う。`local` では常に試せるようにし、`doctor` で確かめる | `files`、`har` などの宣言 |
| プロジェクトの定義に承認を求めない | MCP の設定ファイルと同じ扱い | 初回の承認 |

最後の判断には危険が伴う。clone したリポジトリの `browsers.json` は、任意のコマンドを起動でき、`${VAR}` の値を外部へ送れる。信頼できないリポジトリでは、使う前に中身を確かめる必要がある。

## 根拠になった測定

ローカルのテストページで、各1回確かめた結果である。

| ブラウザ | 操作 | 移動先の制限 | アップロード | ダウンロード | HAR |
| --- | --- | --- | --- | --- | --- |
| Chrome、headless shell | ○ | ○ | ○ | ○ | ○ |
| Lightpanda 1.1.0-nightly | ○ | ○ | ○ | × | ○ |
| Obscura 0.2.8 | ○ | ○ | `--allow-file-access` が必要 | × | POST の本文が入らない |

`doctor --browser` は、`chrome`、`headless-shell`、`chrome:windows`、Lightpanda、Obscura、Docker の Kitesurf で、起動から停止まで通った。

## 制限と未確認の点

- CloakBrowser と Cloudflare の定義は、実機で確かめていない。
- 実際のウィンドウでの操作の記録、`remote` でのタブの復旧、`chrome:windows` のウィンドウ表示とミラー化していない WSL は確かめていない。
- 内蔵の Chrome を定義に移した前後で、Jev を使う実タスクの成功率を比べていない。
- できない機能の失敗は、エラーにならないことがある。ダウンロードは何も残らず、アップロードは `uncertain` で止まる。
- ブラウザが異常終了すると、その接続の HAR は残らない。
- CloakBrowser のライセンス席の空き待ちは、宣言では表せない。
