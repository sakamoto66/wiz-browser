# ブラウザ

[English](browsers.md) | 日本語

wiz-browser が使えるブラウザと、ブラウザを追加するファイル `browsers.json` の仕様をまとめます。

## 内蔵ブラウザ

| 名前 | 実行するもの | 窓・`[person]`・録画・`profile` | `files`・`download_dir`・`har` | `allowed_domains` |
| --- | --- | --- | --- | --- |
| `chrome` | Linux の `google-chrome` | 使える | 使える | 使える |
| `chrome:windows` | WSL から Windows の `chrome.exe`（[設定](#wsl-から-windows-の-chrome-を使う)） | 使える | 使える | 使える |
| `headless-shell` | `chrome-headless-shell` | 使えない | 使える | 使える |

`auto`（既定）は、窓もプロファイルも不要で `headless-shell` が入っているか定義されていればそれを、そうでなければ `chrome` を選びます。

どれも [`assets/browsers.json`](../../assets/browsers.json) に書かれた普通の `local` の定義です。`headless-shell` は窓のない Chromium で、メモリはヘッドレスの Chrome の約半分です。`WIZ_BROWSER_HEADLESS_SHELL`、`PATH`、Playwright のキャッシュの順に探します。`WIZ_BROWSER_VIEWPORT` か Playbook の `viewport` で変えなければ、どれも 1280x720 で表示します。

## ブラウザの選び方

優先順は、`browser_do(browser)`、`WIZ_BROWSER_ENGINE`、`browsers.json` の `default`、`auto` です。

## ブラウザの追加

```bash
npx skills add sakamoto66/wiz-browser
```

そのうえで、コーディングエージェントに「wiz-browser に Lightpanda を追加して」のように頼みます。スキル `wiz-browser-setup` には、Lightpanda・Obscura・Kitesurf・CloakBrowser・任意の Docker イメージ・CDP アドレス・Cloudflare Browser Run の[ひな型](../../skills/wiz-browser-setup/references/)があります。切り替え、削除、起動できないときの切り分けも頼めます。ファイルは手でも書けます。以下はその仕様です。

## `browsers.json` の場所

| 順 | 場所 |
| --- | --- |
| 1 | 内蔵の定義（`chrome`・`chrome:windows`・`headless-shell`） |
| 2 | ユーザー: `~/.wiz-browser/browsers.json`（`WIZ_BROWSER_HOME` を設定した場合はその下） |
| 3 | プロジェクト: 作業ディレクトリから上にたどって最初に見つかる `.wiz-browser/` の `browsers.json`（ホームディレクトリの下では、その手前まで。それ以外では Git のルートまで、Git の外なら作業ディレクトリだけを探す） |

- 後のものが優先します。同名のエントリは丸ごと置き換わり、キー単位では混ざりません。
- ファイルは呼び出しのたびに読みます。編集に再起動は要りません。起動済みのセッションは、起動時の定義を使い続けます。
- プロジェクトのファイルは承認なしで使われます。コマンドを実行でき、環境変数を外部へ送れるので、clone したリポジトリでは内容を確認してください。

## 全体の形

```json
{
  "default": "lightpanda",
  "browsers": {
    "lightpanda": {
      "type": "local",
      "command": "lightpanda",
      "args": ["serve", "--host", "127.0.0.1", "--port", "{port}"]
    }
  }
}
```

| キー | 型 | 必須 | 内容 |
| --- | --- | --- | --- |
| `default` | 文字列 | いいえ | 指定がないときのブラウザ名。`auto` も書ける。プロジェクト側がユーザー側より優先 |
| `browsers` | オブジェクト | いいえ | 名前と定義の組 |

- 名前は英数字で始め、英数字と `_` `.` `:` `-` を使えます。`auto` は使えません。
- ここにないキー、型の誤り、空の文字列（`args` などの配列や `env` などのオブジェクトの中身を除く）はエラーです。

## 型

すべての定義に `type`（`local`・`remote`）が必須です。`local` は `ref` の有無で動きが変わります。

### `ref` を付けた `local`: 内蔵を元にした設定

`chrome`・`chrome:windows`・`headless-shell` は、wiz-browser に同梱された `local` の定義です（[`assets/browsers.json`](../../assets/browsers.json)）。`ref` はその定義を元にします。書いたキーは元のキーを置き換え、`args` と `env` は元の内容に追加します。

| キー | 型 | 必須 | 意味 |
| --- | --- | --- | --- |
| `ref` | `chrome`・`chrome:windows`・`headless-shell` | **はい** | 元にする内蔵 |
| 次の節の各キー | | いいえ | 内蔵の同じキーを置き換える。`args` と `env` は追加 |

エントリの名前は自由です。内蔵と同じ名前にすれば、その内蔵の設定を置き換えます（その場合も `ref` が必要で、なければ普通の `local` です）。`chrome` を元にした定義の保存プロファイルは、Chrome のものと同じです（`~/.wiz-browser/state/profiles`。`chrome:windows` は `%LOCALAPPDATA%\wiz-browser\profiles`）。

### `local`: CDP を提供するコマンド（`ref` なし）

wiz-browser はコマンドを起動し、MCP サーバーの子プロセスがセッションの間、接続を保持します。

| キー | 型 | 必須 | 既定 | 内容 |
| --- | --- | --- | --- | --- |
| `command` | 文字列 | **はい** | | 実行するコマンド |
| `args` | 文字列の配列 | いいえ | `[]` | 引数 |
| `env` | 文字列のオブジェクト | いいえ | `{}` | コマンドに足す環境変数 |
| `url` | 文字列 | いいえ | `http://127.0.0.1:{port}` | CDP のアドレス。`{port}` も `{id}` も含まないものは、すでに動いているブラウザとみなし、どのセッションもそこへ接続して `command` は実行しない（`profile` か `headed` を使う実行を除く） |
| `stop` | `{command, args}` | いいえ | | セッション終了時に実行する（コンテナの削除など）。`command` は必須。30秒で打ち切り、失敗は無視 |
| `profile` | `{args}` | いいえ | | 保存プロファイルのフォルダ（`{profile}`）の渡し方。ないと `profile` は指定できない |
| `headed` | `{args}` | いいえ | | ウィンドウを表示させる引数。ないと `headed` は指定できない。常に表示するブラウザは `[]` |
| `headless` | `{args}` | いいえ | | `headed` を指定しない実行で足す引数（`{headed_args}` の位置に入る） |
| `startup_ms` | 正の整数 | いいえ | `15000` | 起動を待つ時間。`WIZ_BROWSER_STARTUP_MS`（未設定なら 15000）より短くはならない |
| `compat` | 真偽値 | いいえ | `false` | 実際の入力やレイアウトがないエンジンなら `true` |
| `dedupe_targets` | 真偽値 | いいえ | `false` | `Target.attachedToTarget` を重複して送るなら `true` |
| `allowed_domains` | 真偽値 | いいえ | `false` | CDP の `Fetch` が文書リクエストをすべて止められるなら `true`。`ref` がなければ `doctor --browser` がリダイレクトと `window.open` で確かめる |

`command`・`args`・`url`・`stop` では、`{port}` が割り当てた空きポート、`{id}` がセッションごとの名前になります。コマンドは前面で動き続ける必要があります（終了するとセッションも終わります）。`{data_dir}` は保存プロファイルのフォルダー（指定がなければ、セッション終了時に削除する一時フォルダー）、`{width}` と `{height}` はページの大きさ、`{height+87}` はブラウザの枠 87px を足した高さです。`command` の `{headless-shell}` は、このマシンで見つかった headless shell、`{windows-chrome}` は Windows 側の `chrome.exe` です。

#### Windows 側のブラウザ（WSL）

`args`（または `profile.args`）に `{windows_data_dir}` を書いた定義は、WSL の Windows 側で動くブラウザとして扱います。内蔵の `chrome:windows` がこの形です。

- `{windows_data_dir}` は、保存プロファイルまたは一時フォルダを Windows 形式のパスで表したものです。フォルダは `%LOCALAPPDATA%\wiz-browser\` の下に作ります。
- `{port}` は `0` になります。ブラウザがポートを選び、`{windows_data_dir}` の `DevToolsActivePort` に書く必要があります（Chromium 系の動作）。WSL 側で bind したポートは Windows 側で使えないためです。
- そのポートに接続するには、WSL のネットワークのミラー化が必要です（[設定](#wsl-から-windows-の-chrome-を使う)）。起動時には確認しないので、していないと起動に失敗し、Windows 側にブラウザが残ることがあります。
- アップロードはファイルの内容を渡します。`download_dir` を指定すると、ブラウザは `{windows_data_dir}` の下のフォルダに保存し、wiz-browser がそこからファイルを移します。停止は CDP で行います。
- 開始 URL の `file:` は `//wsl.localhost/...` に変換します。

#### ファイル、ダウンロード、HAR

`files`・`download_dir`・`har` はどの `local` でも指定できます（宣言するキーはありません）。できるかどうかはブラウザしだいで、`ref` のない `local` では `doctor --browser` が3つを試し、できないものを WARN にします。できないブラウザで使うと、アップロードは `uncertain` で止まり、ダウンロードはエラーを出さずに欠けます。HAR に記録するのは http(s) と WebSocket の通信だけです。

アップロードするファイルは、ブラウザにパスで渡します。コンテナのブラウザは作業ディレクトリを同じパスにマウントしてください（`-v {cwd}:{cwd}:ro`。`{cwd}` は `command`・`args`・`url`・`stop` で使えます）。このマウントは、アップロードしない実行でも有効です。

#### 保存プロファイルとウィンドウ

```json
{
  "type": "local",
  "command": "docker",
  "args": ["run", "--rm", "--name", "wiz-{id}", "-p", "127.0.0.1:{port}:9222", "{profile_args}", "IMAGE"],
  "profile": { "args": ["-v", "{profile}:/data"] },
  "stop": { "command": "docker", "args": ["rm", "-f", "wiz-{id}"] }
}
```

- 使うかどうかは実行ごとに指定します。`profile` を指定しない実行では `profile.args` を、`headed` でない実行では `headed.args` を足しません。
- `args` に `{profile_args}`・`{headed_args}` という要素を置くと、そこに差し込みます。なければ末尾に足します（`docker run` はイメージ名より前に置いてください）。
- フォルダは `~/.wiz-browser/state/browser-profiles/<ブラウザ名>/<プロファイル名>` で、ブラウザごとに分かれ、停止後も残ります。停止の前にブラウザを CDP で終了させ、保存内容を書き出させます。
- `browser_session` の `profile_login`・`profile_list`・`profile_delete` は、`browser` でブラウザを指定できます。人がログインするには `headed` と `profile` の両方が必要です。
- 保存プロファイルでログインしたページは Jev（TypeSafe）に送られます。
- 保存できるかはブラウザ側の対応次第です。操作の記録（`browser_playbook` の `record`）には `headed` が必要です。

### `remote`: 別の場所のブラウザ

`url` か `session` の**どちらか一方**が必須です。

| キー | 型 | 既定 | 内容 |
| --- | --- | --- | --- |
| `url` | 文字列 | | 既にある CDP のアドレス |
| `headers` | 文字列のオブジェクト | `{}` | 接続に付けるヘッダー |
| `session` | オブジェクト | | セッションごとにブラウザを作る API |
| `env` | 文字列のオブジェクト | `{}` | `${VAR}` の展開に使う値 |
| `startup_ms` | 正の整数 | `15000` | `local` と同じ |
| `compat` | 真偽値 | `false` | `local` と同じ。`url` のときだけ |
| `dedupe_targets` | 真偽値 | `false` | `local` と同じ。`url` のときだけで、`headers` とは併用できない |
| `remote_tmp_dir` | 文字列 | | ブラウザ側のマシンのフォルダ。指定すると `download_dir` が使えます（下を参照） |

`session` の中身:

| キー | 必須 | 内容 |
| --- | --- | --- |
| `create.url` | **はい** | ブラウザを作るリクエストの URL |
| `create.method` | いいえ | 既定は `POST` |
| `create.headers` | いいえ | 省略するとエントリの `headers` |
| `create.body` | いいえ | JSON として送る。`${VAR}` は展開しない |
| `url_from` | **はい** | 応答の最上位で CDP の URL が入るフィールド名 |
| `id_from` | いいえ | 応答の最上位でセッション ID が入るフィールド名 |
| `delete.url` | `delete` を書くなら**はい** | 終了のリクエストの URL。`{session_id}` が ID になる |
| `delete.method` | いいえ | 既定は `DELETE` |
| `delete.headers` | いいえ | 省略するとエントリの `headers` |

作ったブラウザへの接続には、エントリの `headers` を使います。`delete` は5秒で打ち切り、失敗は無視します。

`url` と `url_from` が指す値は、`http`・`https`・`ws`・`wss` のいずれかです。

#### remote のブラウザからのダウンロード

remote のブラウザは `remote_tmp_dir` に保存し、wiz-browser が完了したファイルを CDP で読み戻して `download_dir` に書きます。ブラウザが書き込みと読み出しのできるフォルダを指定してください。Cloudflare Browser Run が読めるのは `/tmp/browser-run-downloads` の下だけです。

- 100 MiB を超えるファイルと読み出せないファイルは、理由を付けて失敗と報告します。
- `remote_tmp_dir` に保存したコピーは削除しません。ブラウザかそのマシンがなくなるまで残ります。
- ブラウザ側でファイル名が失われ、`download` になることがあります。

## `${VAR}` の展開

- `${VAR}` は環境変数の値、`${VAR:-既定値}` は未設定なら既定値になります。空の値は未設定と同じです。
- 展開するのは、`env` の値、`local` の `command`・`args`・`profile.args`・`headed.args`・`headless.args`・`url`・`stop`、`remote` の `url`・`headers`・`remote_tmp_dir`・`session` の `url` と `headers` です。
- エントリの `env` は、同じエントリのほかの値の展開にも使えます。`env` の値同士は参照できません。
- 未設定で既定値もないと、変数名を示して失敗します（`stop` と `delete` は黙って省きます）。
- 展開はブラウザの起動時と接続時に行います。セッション状態には展開前の定義を保存します。

## できることの比較

| | 内蔵と、`ref` の定義 | `ref` のない `local` | `remote` |
| --- | --- | --- | --- |
| 窓（`headed`）、録画 | できる（`headless-shell` を除く） | `headed` を書けばできる | できない |
| 保存プロファイル（`profile`） | できる（`headless-shell` を除く） | `profile` を書けばできる | できない |
| `auth` | できる | できる | できる |
| `files` | できる | ブラウザによる | できない |
| `download_dir` | できる | ブラウザによる | `remote_tmp_dir` があればできる |
| `har` | できる | ブラウザによる | ブラウザによる |
| `allowed_domains` | できる | `allowed_domains: true` を書けばできる | できない |

## 許可ドメイン

Playbook とサイトプロファイルの `allowed_domains`、`browser_do` の `allow_domains` は、ページを読み込んでよいホストを制限します。`domains` は一致に使うだけで、制限しません。

- 書いたホストとそのサブドメインを許可します。ポートを書くと、そのポートだけを許可します。
- 文書のリクエストをすべて調べます。開始ページ、リンク、リダイレクト、新しいタブ、フレームが対象です。ログインで経由するホストも書いてください。
- スクリプト、画像、`fetch` は調べません。実行が別のサイトへそれるのを防ぐためのもので、ファイアウォールではありません。
- 守らせることができないブラウザは、開始時に拒否します。

## WSL から Windows の Chrome を使う

WSL から Windows 側の `chrome.exe` を起動するには `WIZ_BROWSER_ENGINE=chrome:windows`（または `browser_do(browser: "chrome:windows")`）を使います。既定（`auto`）は `headless-shell` または Linux `chrome` を使います。

Windows Chrome は Windows 側の `127.0.0.1` でデバッグ待機するため、WSL のネットワークをミラー化する必要があります：

```ini
# %USERPROFILE%\.wslconfig
[wsl2]
networkingMode=mirrored
```

設定後、PowerShell で `wsl --shutdown` を実行してください。起動時にミラー化は確認しないので、設定していないと起動に失敗し、Windows 側に Chrome が残ることがあります（`wiz-browser doctor --browser chrome:windows` で確認できます）。ローカルの `file:` URL は `file://wsl.localhost/...` として開かれます。

## ブラウザの確認

```bash
wiz-browser doctor                    # ファイルの構文とキー、未定義の変数、見つからないコマンド
wiz-browser doctor --browser NAME     # 起動し、クリック、2つ目のタブ、window.open、allowed_domains（宣言がある場合）、アップロード、ダウンロード、HAR を試して停止する
```

`doctor --browser` は Jev を呼ばず、API キーも要りません。
