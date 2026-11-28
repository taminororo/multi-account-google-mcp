# multi-account-google-mcp

複数のGoogleアカウント(Gmail・Drive・Calendar)を、1つのMCPコネクタから操作できるセルフホスト型MCPサーバー。
OAuthトークンは第三者サービス(Composio等)に預けず、自分の手元で暗号化して管理する。

詳細設計・背景・調査結果は `docs/private/design.md` を参照。設計判断に迷ったら、まずそこを読むこと。

## 現在のステップ

**ロードマップのステップ1〜4のコードは実装済み。次は実アカウントでの動作確認**(`docs/verification.md`)。
メンテナーが手で行う作業(Google Cloud の設定から公開まで)は `docs/private/next-steps.md` にまとめてある。結果を伝えられたら、そこのチェックと design.md 14章を更新する。

- [x] ステップ1: 雛形、暗号化ストア、CLI、`list_accounts` / `gmail_search_threads` / `gmail_get_thread`、`"all"` とグループ
- [x] ステップ2: Gmail の書き込み系とアカウント単位の権限、Gmail フィルタ
- [x] ステップ3: Drive と Calendar(`calendar_find_free_time` の横断対応を含む)
- [x] ステップ4のコード: Streamable HTTP + MCP 認可(`serve --http`)、`docs/deploy.md`、Dockerfile
- [ ] 実アカウント2〜3個での動作確認(`docs/verification.md`)
- [ ] ステップ4の公開(Proxmox + Cloudflare Tunnel)と Claude.ai への登録
- [ ] ステップ5: OSS公開(GitHub リポジトリ作成、npm 公開、README の画像・動画)
- ステップ6(Slack・Notion)は保留のまま

詳細は `docs/private/design.md` の16章(ステップ1の決定)と17章(ステップ2〜4の決定)。

## よく使うコマンド

- `npm test` / `npm run typecheck` / `npm run build`
- `npm run dev -- account list`(ビルドせずにCLIを実行)
- `npm install パッケージ名` で個別に追加すると、npm の不具合で vitest のネイティブバイナリ(rolldown)が消えることがある。`Cannot find native binding` が出たら `node_modules` と `package-lock.json` を消して `npm install` し直す
- テストや手元の試験では `MAGM_DATA_DIR` と `MAGM_KEY_FILE` で一時ディレクトリを指定し、本物のデータディレクトリに触れない

## 技術スタック

- TypeScript(strict, ESM)、Node.js LTS
- `@modelcontextprotocol/sdk`: MCPサーバー
- `googleapis` / `google-auth-library`: Gmail・Drive・Calendar API、OAuth
- `zod`: ツール引数と設定ファイルのスキーマ
- `p-limit`: 複数アカウントへの並列実行の同時数制御
- テスト: `vitest`(Google APIはモックする)
- 保管: 暗号化JSON(決定済み。理由は `docs/private/design.md` 16章)
- CLI: `commander`
- HTTP: `express`(MCP SDK の認可ルーターと Streamable HTTP トランスポートを使う)

## 守ること

- **秘密情報をリポジトリに入れない。** OAuthクライアントシークレット、トークン、暗号鍵は、すべて `.gitignore` 対象のデータディレクトリか環境変数・OSキーチェーンに置く。OSSとして公開する前提で書く
- **トークンは保存時に必ず暗号化する**(AES-256-GCM)。平文のトークンをログやエラーメッセージに出さない
- **アカウント数に上限を設けない。** 配列・DBで扱い、アカウントが2つの前提のコードを書かない
- **書き込み系ツール(送信・返信・転送・削除・共有など)では `account` の省略を許さない。** `"all"` やグループ指定も不可
- **複数アカウントの結果には、必ず各項目に `account`(エイリアス)を付ける**
- 1アカウントの失敗で全体を失敗させない。成功分と `errors` を分けて返す
- ツール名・引数は、Claude標準のGmail/Driveコネクタに揃える(`docs/private/design.md` のツール一覧)

## 検討済みで採用しない案(再提案しないこと)

- **Composio / Nango などのホスト型連携サービス**: トークンとメール本文が第三者のサーバーを通る。Composioは2026年5月にトークン流出の事故を起こしている
- **自分がOAuthアプリを持ってトークンを預かるホスト型サービス化**: 「トークンを第三者に預けない」という目的と矛盾する
- Slack・Notion対応は、OAuthアプリを作る権限を確認中のため保留(Googleを先に完成させる)

## ユーザーとのやり取り

- 日本語で説明する
- 技術的なたとえは、PythonではなくTypeScriptで行う
