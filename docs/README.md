# wiz-browser documentation / 文書の案内

Documentation for wiz-browser 3.0. Design and research documents are in Japanese only.
wiz-browser 3.0 の文書です。設計と研究の文書は日本語だけです。

## Use it / 使う

| English | 日本語 | Contents / 内容 |
| --- | --- | --- |
| [README](../README.md) | [README](../README.ja.md) | Overview, installation, safety / 概要、導入、安全 |
| [Usage guide](guide/usage.md) | [利用ガイド](guide/usage.ja.md) | Tasks, sign-in, troubleshooting / 仕事別の使い方、ログイン、困ったとき |
| [Making sites easy to test automatically](guide/site-testing.md) | [サイトを自動で検証しやすくする](guide/site-testing.ja.md) | `navigator.webdriver` in tests / 検証での `navigator.webdriver` の扱い |
| [Moving from 1.0 to 2.0](guide/migration-v2.md) | [1.0 から 2.0 への移行](guide/migration-v2.ja.md) | What to change / 変えるところ |

## Look it up / 調べる

| English | 日本語 | Contents / 内容 |
| --- | --- | --- |
| [Tools](reference/tools.md) | [ツール](reference/tools.ja.md) | The 4 tools, 1-call `browser_do`, statuses / 4つのツール、1コール実行、status |
| [Playbooks and site memory](reference/playbooks.md) | [Playbook とサイト記憶](reference/playbooks.ja.md) | TOML files, matching, approval / TOML の形式、照合、承認 |
| [Browsers](reference/browsers.md) | [ブラウザ](reference/browsers.ja.md) | Built-in browsers, `browsers.json`, WSL / 内蔵ブラウザ、`browsers.json`、WSL |
| [Configuration](reference/configuration.md) | [設定](reference/configuration.ja.md) | Files, sign-in, environment variables, logs / 保存場所、ログイン、環境変数、ログ |

[Starter playbooks / Playbook のひな型](../examples/playbooks/)

## Develop it / 開発する

| English | 日本語 | Contents / 内容 |
| --- | --- | --- |
| [Developing wiz-browser](../DEVELOPMENT.md) | [wiz-browser の開発](../DEVELOPMENT.ja.md) | Setup, layout, tests, releases / 準備、構成、テスト、リリース |
| — | [AGENTS.md](../AGENTS.md) | Rules for this repository / このリポジトリの規則 |

## Design / 設計

| 文書 | 内容 |
| --- | --- |
| [全体の設計](design/architecture.md) | 役割分担、プロセス、守る原則。最初に読む |
| [計画と実行ループ](design/planning.md) | 4層ループ、知覚と調停、決定論走査、停止条件 |
| [学習](design/learning.md) | facts、Playbook、Site Memory、承認 |
| [ブラウザの定義と接続](design/browsers.md) | 定義の型、起動、CDP 接続、移動先の制限 |
| [セッションの終了](design/session-lifecycle.md) | 閉じる順序、異常時の後始末、HAR |
| [AI レビュー体制と決定論的品質ゲート](design/ai-review.md) | 決定論ゲート、2 段階 AI レビュー、無限指摘防止、自動マージ |
| [検証・チェックポイント・停止条件・分岐](design/checks-and-control-flow.md) | 統一条件式、3つの意味論、4ツール化 |
| [Playbook に残すものと checkpoint](design/playbook-checkpoint.md) | 用途別に残す項目、checkpoint の検討メモ |
| [送信・削除の誤操作を防ぐ](design/press-safety.md) | 実装前。操作の種類、同一性、押した記録、押す前の関門 |
| [完了の判定と引数の扱い](design/completion-contract.md) | 実装前。完了の出口、続きの呼び出しの引数、`verified` の意味 |
| [一覧を読む](design/list-reading.md) | 実装前。ページ送り、読めた範囲、価格、詳細の巡回 |
| [ページの事実を取り出す](design/page-facts.md) | 実装前。数と日付、値と欄の対応、入力欄の観測 |
| [秘密と個人情報を残さない](design/data-protection.md) | 実装前。書き出し先の表、伏せ字、URL の形 |

## Research / 研究

| 文書 | 内容 |
| --- | --- |
| [研究ツール](research/tools.md) | 一括実行、ダッシュボード、研究用サーバー |
| [一括検証の前提](research/batch-verification.md) | acpx の使い方、ホストごとのガード、未確認の点 |
| [WebArena-Verified](research/webarena-verified.md) | ベンチマークの実行と採点 |
| [Playbook 学習モードと検証の設計](research/playbook-training-design.md) | 正解確認リトライによる Playbook 生成（Stage 2）と参照 ON/OFF 検証の設計 |
| [学習の検証の見直し案](research/learning-verification-plan.md) | 学習の目的と今の実装の差、変更案（検討メモ） |
