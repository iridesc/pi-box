# pi-box：永続マルチAgent管理コンソール

[中文](README.md) · [English](README.en.md)

「マルチプロジェクト・多階層 Agent・永続セッション」を、セルフホスト可能な Web 管理コンソールに収めました：
**pi-box は自分のマシンでマルチAgentワークベンチを動かしたい人向け**です——プロジェクトアシスタントが多階層の直属
Agent へタスクをディスパッチし、セッション・定時タスク・設定はコンテナ再起動後もそのまま復元され、クラウドサービスに依存しません。

[![build](https://github.com/iridesc/pi-box/actions/workflows/build.yml/badge.svg)](https://github.com/iridesc/pi-box/actions/workflows/build.yml)

`イメージ ghcr.io/iridesc/pi-box:latest` · `実行環境 Podman / Docker` · `ストレージ SQLite（セルフホスト）`

## 機能マップ

基盤は **pi-durable**（永続実行カーネル）です：すべての状態は**コミットして初めて外部に visible** になり、プロセスが途中でクラッシュしても再起動時に**前回のチェックポイントから続きを実行**でき、コンテナ再起動後もセッション・定時タスク・設定が**そのまま復元**されます。

**マルチプロジェクトと Skill**

- マルチプロジェクト：`/workspace` 内の各ディレクトリが 1 プロジェクトで、プロジェクト間はデータと Agent が完全に分離；
- Skill：必要に応じて読み込まれる専門説明——名前とパスのみを登録し、モデルが一致と判定したときにだけ本文を読み、コンテキストを消費しません。

**安定性と永続化**

- セッション・ディスパッチ・タスクはすべて Durable SQLite（`pi-durable`）に保存：コミットして初めて外部に visible になり、プロセスが途中で落ちても再起動時に続きを実行できます（未完了のモデルリクエストは失敗として再試行）；
- コンテナ再起動後もセッション／定時タスク／設定はそのまま復元され、`harness.resume()` が前回残った永続タスクを continuation 実行します；
- 定時タスクは `abandonOnRestart` 対応：再起動時に中断して再実行せず、副作用のあるコマンドの重複実行を回避；
- セッション単位の障害分離：問題のあるセッションは降格・隔離されて他のセッションを巻き込まず、自動リトライとウォッチドッグが最後の受け（ハングしたツールは失敗と判定され、同時実行数の枠が解放されます）。

**多階層 Agent と継承**

- プロジェクトアシスタント + 多階層の直属 Agent（階層は Agent パスで決定）；階層と定義は durable データベースに保存され、編集のたびにロールバック可能な revision が残ります；
- 遺伝プロンプト（heredity）：Agent ツリーを「外 → 内」へ継承（システム → プロジェクトルート → 祖先チェーン → 自分）；一处の変更がサブツリー全体に効き、兄弟ブランチと祖先には見えません——これはプロンプトのコピーではなく、継承チェーンです；
- ディスパッチのセッションモード（`sessionMode`）：再利用／新規の制御が可能で、`!` サフィックスは強制宣言（競合は即エラー）；
- 分子 Agent の分岐：マルチセッション・同名競合の回避・再帰終了（`abort_conversation` はセッションツリーの後順で終了）。

**MCP（クライアント + サーバー + 管理）**

- MCP クライアントとして：任意の stdio / Streamable HTTP MCP サーバーをサーバー単位で接続し、`mcps` / `mcpTools` でロール別に絞り込み、サーバーレベル／per-tool レベルの出力上限を設定でき、接続できないサーバーも可視で自己回復；
- MCP サーバーとして：`/mcp` エンドポイント（Streamable HTTP）+「🔑 MCP Token」管理（平文は一度だけ表示され、sha256 のみ保存）、呼び出し監査は `mcp-audit.log` に記録；
- 自前の Agent はプロセス内で自前の MCP に直接接続可能（`url: "internal://pi-box"`、ハンドシェイクもトークン検証もなし）；
- プラットフォーム自体も MCP から管理できます：プロジェクト一覧、セッション一覧／セッション読み取り、メッセージ送信、定時タスク一覧、レポート一覧／レポート読み取り、アクティブセッションツリー、セッションツリー、セッション終了——全 10 のツール。

**モデルとコンテキスト**

- プロバイダーとモデルの 2 層構成：OpenAI / Anthropic / Gemini などの組み込みソース + Ollama / vLLM などの自建ソース、モデル単位の能力（推論／画像／コンテキスト／出力上限）、API Key は `$ENV` でシークレットを参照可能；
- モデル単位の同時実行数上限 + FIFO キュー + 同時実行数枠；
- 自動_compact（デフォルト有効：しきい値 90／バックグラウンド開始 80／保持比率 30）、保持量はモデルウィンドウの比率で計算；
- 思考レベル（`off … max`、モデル単位デフォルト + Agent 単位の上書き）；
- プロバイダーレベルのリトライ（指数バックオフ + ジッター）；
- スティリングキューとマージスティリング（steer）、コンテキスト使用量の可視化。

**定時タスク**

- cron / 間隔 / 毎日 / 平日 / 毎週 / 毎月 / 一回のみ；純コマンド／純モデル／コマンド + モデルの組み合わせで、Linux cron に依存しません；実行ロック、スキップ終了コード、同時実行ポリシー skip / queue。

**レポートとファイル**

- レポートグループ + 公開レポート（`report_publish`、content にプロジェクト内ファイルパスを指定可；公開リンクはログイン不要 + 非公開リンク）；
- ファイル閲覧：ディレクトリ一覧／テキスト + コードプレビュー／Markdown レンダリング／画像・PDF・音声動画のインライン表示／アップロード・ダウンロード／Range ドラッグでのシーク、ファイルツリーは左カラムでインライン展開；
- セッションの添付ファイルは `.pi-box/uploads/` に保存；
- 大きい画像の処理：縦に長い画像は 15% の重なりでチャンク分割／等比縮小、辺長しきい値 1568 は設定可能。

**運用と UI**

- セッションデータベースのオンラインバックアップ（🧰 システムメンテナンス → 💾 バックアップ、サービスを中断しない）、ログ／データベースの保持ポリシー、統一メンテナンス時刻とメンテナンスウィンドウ；
- セッションツリー + アクティブセッションポップアップ + 未読／完了通知；
- ログインページ + サーバーサイドのセッション cookie 認証、ブランディングカスタマイズ（タブのタイトル／アイコン）、ヘッダーの「About」ダイアログ（バージョン commit sha）。

![メイン画面：プロジェクトツリー + セッション一覧 + ディスパッチと回流の会話](docs/images/01-overview.png)

![プロジェクトのファイル閲覧：ファイルツリー + コードプレビュー](docs/images/03-files-preview.png)

## 3 ステップのクイックスタート

> 独自のモデル API Key が必要です（pi-box はモデルを同梱せず、ゼロ設定も約束しません）。

1. **env ファイルをコピー**：

   ```bash
   cp .env.example .env
   ```

2. **ビルドして起動**（Podman でも Docker でも可）：

   ```bash
   podman compose up -d --build   # or docker compose up -d --build
   ```

3. **管理コンソールを開く**：<http://127.0.0.1:8790> にアクセスし、システム設定でモデルプロバイダー・
   モデル・API Key を入力すれば、会話とディスパッチを始められます。

本番環境では公開イメージ `ghcr.io/iridesc/pi-box:latest` の直接プルを推奨します。詳しくは
[モデル設定 · 本番デプロイ](docs/guide/model-providers.md) を参照してください。

## リレーションとデータ永続化の全体像

```mermaid
flowchart TD
  P["项目目录（/workspace 下）"] --> A["项目助理（durable 数据库中的 Agent 定义）"]
  A -->|subagent 派发| G["直属 Agent（durable 数据库中的 Agent 定义）"]
  G -->|可再派发| C["更深层 Agent（durable 数据库中的 Agent 定义）"]
  A --> S["会话（Durable SQLite）"]
  G --> S
  T["项目定时任务（durable 文档）"] -->|到点提交| A
  P --> F["项目文件 / 项目 Skill"]
  D[("agent-home/.pi-boxd")] -.持久化.-> S
```

セッションとタスクの完全な履歴は `agent-home/.pi-boxd` の SQLite に保存されます；本番環境でバックアップするのは
`workspace/` と `agent-home/` の 2 つのディレクトリだけで構いません（[運用操作](docs/guide/operations.md) を参照）。

## 環境変数（認証関連）

- `PI_BOX_AUTH_USERNAME` / `PI_BOX_AUTH_PASSWORD`：管理コンソールの認証情報；パスワードが空の場合、認証はオフ（ログインページは表示されず、リクエストはそのまま通過）。
- `PI_BOX_COOKIE_SECURE`：`1` / `true` のとき、ログイン時に発行されるセッション cookie（`pisid`）に `Secure` 属性を付与；**デフォルトでは付与しない**ので、ローカルの `http://127.0.0.1` 直接接続デバッグに便捷。

完全な変数一覧は[運用操作 · 環境変数](docs/guide/operations.md)を参照してください。

## セキュリティの推奨

- 認証は HTTP Basic ダイアログから**ログインページ + サーバーサイドのセッション cookie** へ変更済み：未ログインで管理コンソールにアクセスすると `/login` へリダイレクトされ、ログイン状態は `pisid` cookie が保持します（30 日スライディング TTL）、ページ内にログアウトの入口を用意しています。
- 公開レポート `/r/<slug>/...` は引き続き**匿名で到達可能**（リンクを得た人なら誰でも閲覧可）；公開グループに発行する前に、内容を外部公開してよいか自身で確認してください。
- **ローカル直接接続をインターネットに公開しないこと**：http 下では認証情報とセッション cookie は平文で送信されます；HTTPS リバースプロキシ経由で外部提供が必要になる場合は `PI_BOX_COOKIE_SECURE=1` を設定してください。

## ドキュメント索引

手册は中国語のみです。

すべてのマニュアルはトピック別に `docs/guide/` 配下へ整理されており、入口の索引は **[docs/README.md](docs/README.md)** を参照してください：

- [クイックスタート（アーキテクチャと起動）](docs/guide/quickstart.md) · [モデル設定](docs/guide/model-providers.md) · [MCP と外部サービス](docs/guide/mcp.md)
- [プロジェクトと Agent](docs/guide/projects-agents.md) · [Skill 管理](docs/guide/skills.md) · [プロジェクトの定時タスク](docs/guide/schedules.md)
- [プロジェクトのファイル閲覧](docs/guide/file-browser.md) · [メタプロジェクト](docs/guide/meta-project.md) · [システムメンテナンス](docs/guide/data-cleanup.md)
- [運用操作（バックアップ／環境変数／セキュリティ）](docs/guide/operations.md) · [大きい画像の処理](docs/guide/image-handling.md) · [ブランディングカスタマイズ](docs/guide/branding.md) · [UI コンポーネント規約](docs/guide/ui-components.md)

画面一覧：

![アシスタント設定 · 直属 Agent](docs/images/04-assistant-agents.png)

![システム設定 · モデルソース](docs/images/05-models.png)

![直属 Agent 自身のセッション](docs/images/02-subagent.png)

## 開発者 / コントリビューター

- [アーキテクチャ説明 docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- [変更ログ docs/CHANGELOG.md](docs/CHANGELOG.md)
- [アーキテクチャ決定記録 docs/adr/](docs/adr/)（データディレクトリアクセス方針、Agent 階層など全 32 篇）

ローカルでの開発と検証には、サポート済みの分離エントリ `node scripts/dev-sandbox.mjs` を使ってください。
詳しくは[運用操作 · 分離インスタンス](docs/guide/operations.md)を参照してください。