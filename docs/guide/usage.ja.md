# 利用ガイド

[English](usage.md) | 日本語

コーディングエージェント（Claude Code・Antigravity・Codex CLI・OpenCode・Pi などの MCP クライアント）を通して、ブラウザの作業を任せる方法をまとめます。導入は [README](../../README.ja.md#クイックスタート)、入力と返答のすべては[ツールのリファレンス](../reference/tools.ja.md)を参照してください。

## 環境を確かめる

```bash
npx -y wiz-browser@latest doctor
npx -y wiz-browser@latest doctor --vision   # 任意: Jev Vision も試す
```

`[FAIL]` の行があれば、先に `fix:` の行のとおりに直します。

## 作業を任せる

普段の言葉で頼みます。

```text
HOTEL PLANISPHERE で、来月の第1土曜から2泊、2名で予約して
```

1. **先にページを開きます。** エージェントが目的とアドレスを付けて `browser_do` を呼ぶと、wiz-browser がページを開いて入力欄を返します。計画は実際の画面を見て立てます。
2. **エージェントがチェックリストを書きます。** 項目には、何が成り立てばよいかと、それをどう見分けるかを書きます。順番やクリックの手順は書きません。足りない値はあなたに聞き、予約・購入・送信・削除の前には確認します。
3. **Jev が操作します。** 画面の要素と渡された値の中から操作を1つずつ選び、全項目が済むまで進めます。
4. **エージェントが結果を確かめ**、セッションを閉じます。

途中で止まったら、エージェントがチェックリストや値を直し、同じページから続けます。ログイン、確認コード、CAPTCHA が出たら、あなたがブラウザの窓で操作します。

### こつ

- どこで止まるかを伝えます。「確認画面まで。予約ボタンは押さないで」など。
- 何も変えたくないときは「読み取り専用で」と頼みます。フォームの送信、アップロード、フォームの外のボタンを拒否します。
- サイトの外へ出てほしくないときは、行ってよいホストを伝えます（`allow_domains`）。

## 読み取りと抽出

| したいこと | エージェントが使うもの |
| --- | --- |
| 表や一覧をファイルにする | `browser_read(mode: "extract", kind: "table", format: "csv", out: "plans.csv")` |
| 条件に合う行すべての詳細を集める | `browser_read(mode: "drilldown", match: "在庫あり", fields: ["価格", "納期"])` |
| 長い一覧から最安を選ぶ | チェックリストの `compare` の項目 |
| 長い一覧から条件に合うものを全部集める | チェックリストの `collect` の項目 |
| グラフや canvas の内容を知る | `browser_read(mode: "visual", question: "右肩上がりですか？", choices: ["はい", "いいえ"])` |

`extract` は値をコードで写すので、モデルの書き間違いは起きません。結果が `COMPLETE` かを確かめてください。`PARTIAL` は何かが欠けています。

## 画面を検査する

```text
browser_verify(checks: ["text:予約を完了しました", "field:人数=2", "visual:緑のチェックマークが表示されている"])
```

`browser_do` の `done` は申告です。結果が大事なときは `browser_verify` で確かめます。`INCONCLUSIVE` は「判定できなかった」で、「誤り」ではありません。`read_whole: true` を付けると判定できることがあります。

## うまくいった方法を残す

実行の後、エージェントが手順やサイトの facts を残すことを提案します。承認するのはあなたです。プロジェクトで共有するなら、あなたがコミットします。

```text
browser_playbook(action: "save", id: "myservice/search", from_session: true)
browser_do(playbook: "myservice/search", params: { q: "hello" }, allow_draft: true)
browser_playbook(action: "approve", id: "myservice/search")
```

ブラウザの窓で手順を実演し、録画して作ることもできます（`record_start`、`record_stop`）。検査を書いて承認しておくと、`browser_verify(playbook)` が、前回から新しく壊れたところを示します。[Playbook とサイト記憶](../reference/playbooks.ja.md)を参照してください。

```bash
npx skills add sakamoto66/wiz-browser   # wiz-browser-site（教える・保守する）と wiz-browser-setup（ブラウザの設定）
```

## ログインの方法を選ぶ

| 場面 | 使うもの |
| --- | --- |
| 公開サイト、まっさらな状態で始めたい | 指定なし（使い捨てのプロファイル） |
| 毎日使うサービス | `profile`。`browser_session(action: "profile_login")` で一度ログインする |
| 窓を出さない実行 | `auth`。ログイン済みのセッションを `auth_save` で保存する |

> ログインした状態で見たページと、Vision を使ったときの画面の画像は、Jev（TypeSafe API）に送られます。

[セッションとログイン](../reference/configuration.ja.md#セッションとログイン)を参照してください。

## 困ったとき

| 症状 | すること |
| --- | --- |
| `TYPESAFE_API_KEY` がないと言われる | シェルの設定ファイルで export し、エージェントを再起動する。`.env` は読まない |
| `stuck` で止まる | チェックリストを直す、`note` を足す、`browser_act(resume: true)` で1手進める |
| 値を渡したのに `needs_value` になる | 画面に出ている欄のラベルをキーにする |
| `uncertain` で止まる | もう一度実行しない。画面やサービスを確かめ、`abandoned` で閉じて、どうするかを自分で決める |
| 下書きの Playbook が拒否される | `allow_draft: true` で試し、承認する |
| Playbook が使われない | 返答の `broken_files` を見るか、`wiz-browser doctor` を実行する |
| ページの移動が拒否される | そのホストとログインで経由するホストを、`allowed_domains` か `allow_domains` に足す |
| WSL から Windows の Chrome が起動しない | [ネットワークのミラー化](../reference/browsers.ja.md#wsl-から-windows-の-chrome-を使う)を有効にする |
| Google ログインなどが自動操作のブラウザを断る | [ブラウザから印を消す](site-testing.ja.md#ブラウザから印を消す) |
| `browsers.json` のブラウザが動かない | `wiz-browser doctor --browser NAME` を実行する |
