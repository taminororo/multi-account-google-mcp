# 実アカウントでの動作確認手順

テストはすべて Google API をモックしている。ここでは、本物の Google アカウント2〜3個で一通り動くことを確かめる。
書き込み系の確認では、自分宛てにだけ送ること。

## 0. 準備

ビルドして、`mymcp` コマンドを使えるようにする。src を変更したら、ビルドし直す。

```sh
npm run build
```

`npm link` で `mymcp` を PATH に通す。以降の手順で `mymcp` と打てるようにするため。

```sh
npm link
```

## 1. Google Cloud の設定

`oauth setup` が表示する手順に従って、プロジェクトと OAuth クライアント(デスクトップアプリ)を作る。
**同意画面の公開ステータスは「本番環境」にする**(「テスト」のままだと7日でトークンが失効する)。

データディレクトリと暗号鍵を作る。

```sh
mymcp init
```

クライアントIDとシークレットを登録する。シークレットは画面に表示されない入力欄で入れる。

```sh
mymcp oauth setup
```

## 2. アカウントを追加する

1つ目のアカウントを追加する。ブラウザが開くので、「未確認のアプリ」の画面では「詳細 → 移動」で進み、すべての権限を許可する。

```sh
mymcp account add personal --description "個人用" --group me
```

2つ目のアカウントを読み取り専用で追加する。読み取り専用の強制を確かめるため。

```sh
mymcp account add univ --description "大学" --group me --read-only
```

3つ目(任意)はフィルタ作成の権限付きで追加する。

```sh
mymcp account add work --description "仕事用" --gmail-filters
```

一覧で、全アカウントが ACTIVE になっていることを確かめる。

```sh
mymcp account list
```

## 3. Claude Code に登録する

登録コマンドの中身を先に確かめる。

```sh
mymcp connect claude-code --dry-run
```

表示された内容でよければ登録する。

```sh
mymcp connect claude-code
```

Claude Code を新しく起動し、`/mcp` で `google-hub` が connected になっていることを確かめる。

## 4. Claude Code で試すこと

次の依頼を Claude Code に順に出す。括弧内が期待する結果。

| 依頼 | 確かめること |
|---|---|
| 「つながっているGoogleアカウントを教えて」 | `list_accounts` が呼ばれ、全アカウントが出る |
| 「全アカウントで、直近3日の未読メールを探して」 | `account: "all"`。結果の各スレッドに `account` が付く |
| 「group:me のアカウントで "請求書" を探して」 | グループ指定で personal と univ だけが対象になる |
| 「そのスレッドを読んで」 | `gmail_get_thread` に、検索結果と同じ `account` が渡る。日本語が文字化けしない |
| 「personal から自分宛てにテストメールを送って」 | 送信元が personal のアドレスになっている |
| 「univ から自分宛てにメールを送って」 | 読み取り専用なので拒否される |
| 「全アカウントから送って」 | `"all"` は書き込み不可なので拒否される |
| 「全アカウントで最近更新したファイルを見せて」 | Drive の横断。`webViewLink` を開くと正しいアカウントで開く |
| 「来週、全アカウントで1時間空いている時間は?」 | `calendar_find_free_time` が全アカウントの予定を合わせて空きを出す |
| 「work で、newsletter@ からのメールを自動でアーカイブするフィルタを作って」 | Gmail の設定にフィルタが追加される |

## 5. 失効の扱い

https://myaccount.google.com/permissions で、テスト用アカウントの1つからこのアプリの許可を外す。
その後、Claude Code で全アカウント検索をすると、そのアカウントだけが `errors`(`token_expired`)に入り、ほかの結果は返る。

一覧でそのアカウントが EXPIRED になったことを確かめる。

```sh
mymcp account list
```

再認可して ACTIVE に戻す。

```sh
mymcp account reauth personal
```

## 6. 後片付け

確認用に追加したアカウントを外す。Google 側でトークンが取り消されてから、ローカルから消える。

```sh
mymcp account remove work
```

## 結果を記録する

確認できたこと・できなかったことを `docs/design.md` の14章(未決事項)に追記する。
特に「大学や会社の Google Workspace アカウントで認可が通るか」は、手順2でわかる。
