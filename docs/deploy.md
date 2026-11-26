# Claude.ai から使う(HTTP モードのデプロイ)

ロードマップのステップ4。自宅の Proxmox 上でサーバーを動かし、Cloudflare Tunnel で公開して、Claude.ai の「カスタムコネクタ」として登録する。

> **まだ実環境では動作確認していない。** ここに書いた手順は、コードとテスト(`test/http.test.ts`)をもとにまとめたもの。初回は1ステップずつ結果を確かめながら進めること。

## 全体像

```
Claude.ai ──HTTPS──▶ Cloudflare ──トンネル──▶ cloudflared(Proxmox 上)──▶ 127.0.0.1:8787(このサーバー)──▶ Google API
```

- サーバーは **127.0.0.1 にだけ bind する**。外からの入口は Cloudflare Tunnel だけ。ルーターのポートは開けない
- cloudflared は、手元のマシンから Cloudflare へ外向きの接続を張る。そのため、自宅側でポートを開けずに HTTPS で公開できる
- Claude.ai からの接続には、MCP の認可(OAuth 2.1)が必須。トークンを発行する前に、ブラウザで **オーナーパスワード** の入力を求める

### 公開するエンドポイント

| パス | 用途 |
|---|---|
| `POST /mcp` | MCP 本体(Bearer トークン必須) |
| `GET /.well-known/oauth-protected-resource/mcp` | 保護リソースのメタデータ(どの認可サーバーを使うかを Claude に知らせる) |
| `GET /.well-known/oauth-authorization-server` | 認可サーバーのメタデータ |
| `POST /register` | 動的クライアント登録(Claude.ai が自分を登録する) |
| `GET /authorize` | オーナーパスワードの入力画面 |
| `POST /owner-login` | パスワードの検証 |
| `POST /token` | トークンの発行・更新 |
| `POST /revoke` | トークンの取り消し |
| `GET /healthz` | 死活確認(トンネルには出さない) |

アカウントの追加やパスワード変更など、管理用の操作は HTTP には一切出していない。管理は CLI だけで行う。

## 前提

- ドメイン(例: `example.com`)の DNS が **Cloudflare に移管済み**であること。Cloudflare Tunnel で公開するホスト名は、Cloudflare が管理するゾーンにしか作れない
- Proxmox 上に、Debian 12 の LXC コンテナか VM を1つ用意する
- 手元の PC(ブラウザが使えるもの)で、このリポジトリをビルドできること

## 1. 手元の PC でアカウントを準備する

`account add` は、Google のサインイン後に `http://127.0.0.1:ランダムなポート` へ戻ってくる方式なので、ブラウザと同じマシンで実行する必要がある。そこで、アカウントの登録は手元の PC で行い、できたファイルをサーバーへコピーする。

データディレクトリと暗号鍵を作る(README の手順と同じ)。

```sh
mymcp init
```

Google Cloud の OAuth クライアントを登録する。

```sh
mymcp oauth setup
```

Google アカウントを登録する。使うアカウントの数だけ繰り返す。

```sh
mymcp account add work --description "仕事用"
```

## 2. サーバーへファイルをコピーする

次の2つを使う。**別々の場所に置く**こと(store.json と鍵が一緒に漏れると、トークンを復号されてしまう)。

| ファイル | 手元の場所 | サーバーでの置き場所(この手順での例) |
|---|---|---|
| アカウント情報と暗号化トークン | `~/.config/multi-account-google-mcp/store.json` | `/var/lib/mymcp/store.json` |
| 暗号鍵 | `~/.local/share/multi-account-google-mcp/master.key` | `/etc/mymcp/master.key` |

以下の `SERVER` は、サーバーの SSH 接続先(例: `root@192.168.1.50`)に置き換える。

置き場所のディレクトリをサーバー上に作る。scp は存在しないディレクトリにはコピーできないため。

```sh
ssh SERVER mkdir -p /var/lib/mymcp /etc/mymcp
```

store.json をコピーする。

```sh
scp ~/.config/multi-account-google-mcp/store.json SERVER:/var/lib/mymcp/store.json
```

暗号鍵をコピーする。

```sh
scp ~/.local/share/multi-account-google-mcp/master.key SERVER:/etc/mymcp/master.key
```

この先の手順は、すべてサーバー上で実行する。

## 3. サーバーで動かす(方法A: Node.js + systemd)

LXC に Docker を入れたくない場合はこちら。

Node.js 22 を入れる。Debian 12 の標準パッケージは Node.js 18 で、このサーバーは 22 以上が必要なため、NodeSource のリポジトリを使う。

```sh
curl -fsSL https://deb.nodesource.com/setup_22.x -o /tmp/nodesource_setup.sh
```

ダウンロードしたスクリプトの中身を確認してから実行する。

```sh
bash /tmp/nodesource_setup.sh
```

```sh
apt-get install -y nodejs git
```

サーバー専用のユーザーを作る。root で動かさず、データと鍵だけを読めるユーザーに権限を絞るため。

```sh
useradd --system --home /var/lib/mymcp --shell /usr/sbin/nologin mymcp
```

ソースを取得してビルドする。`REPO_URL` はこのリポジトリの URL に置き換える。

```sh
git clone REPO_URL /opt/multi-account-google-mcp
```

```sh
cd /opt/multi-account-google-mcp
```

```sh
npm ci
```

```sh
npm run build
```

データと鍵の持ち主とパーミッションを設定する。鍵とトークンを、サーバー用ユーザー以外から読めないようにするため。

```sh
chown -R mymcp:mymcp /var/lib/mymcp /etc/mymcp
```

```sh
chmod 700 /var/lib/mymcp /etc/mymcp
```

```sh
chmod 600 /var/lib/mymcp/store.json /etc/mymcp/master.key
```

オーナーパスワードを設定する(12文字以上)。Claude.ai から接続するときに、ブラウザでこのパスワードを入力する。パスワードはそのまま保存されず、scrypt のハッシュだけが `/var/lib/mymcp/http-auth.json` に保存される。

```sh
sudo -u mymcp MAGM_DATA_DIR=/var/lib/mymcp MAGM_KEY_FILE=/etc/mymcp/master.key node /opt/multi-account-google-mcp/dist/cli.js http set-password
```

systemd のユニットファイル `/etc/systemd/system/mymcp.service` を、次の内容で作る。`mcp.example.com` は自分の公開ホスト名に置き換える。

```ini
[Unit]
Description=multi-account-google-mcp (HTTP)
After=network-online.target
Wants=network-online.target

[Service]
User=mymcp
Group=mymcp
Environment=NODE_ENV=production
Environment=MAGM_DATA_DIR=/var/lib/mymcp
Environment=MAGM_KEY_FILE=/etc/mymcp/master.key
Environment=MAGM_PUBLIC_URL=https://mcp.example.com
Environment=MAGM_HTTP_HOST=127.0.0.1
Environment=MAGM_HTTP_PORT=8787
ExecStart=/usr/bin/node /opt/multi-account-google-mcp/dist/cli.js serve --http
Restart=on-failure
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/var/lib/mymcp
ReadOnlyPaths=/etc/mymcp

[Install]
WantedBy=multi-user.target
```

ユニットを有効にして起動する。

```sh
systemctl daemon-reload
```

```sh
systemctl enable --now mymcp
```

起動できたかを確認する。`ok` と表示されれば成功。

```sh
curl -s http://127.0.0.1:8787/healthz
```

## 3'. サーバーで動かす(方法B: Docker)

VM か、Docker を入れた LXC で動かす場合はこちら。イメージには秘密情報を入れず、データはボリューム、鍵はファイルのマウントで渡す。

イメージをビルドする(リポジトリのディレクトリで実行)。

```sh
docker build -t multi-account-google-mcp .
```

データと鍵の持ち主を、コンテナ内のユーザー(uid 1000)に合わせる。コンテナは root ではなく uid 1000 で動くため。

```sh
chown -R 1000:1000 /var/lib/mymcp /etc/mymcp
```

オーナーパスワードを設定する。対話入力が必要なので `-it` を付ける。

```sh
docker run --rm -it -v /var/lib/mymcp:/data -v /etc/mymcp/master.key:/run/secrets/magm_key:ro multi-account-google-mcp http set-password
```

サーバーを起動する。`-p 127.0.0.1:8787:8787` で、ホストの 127.0.0.1 にだけ公開する(LAN からは直接つながらない)。

```sh
docker run -d --name mymcp --restart unless-stopped -p 127.0.0.1:8787:8787 -v /var/lib/mymcp:/data -v /etc/mymcp/master.key:/run/secrets/magm_key:ro -e MAGM_PUBLIC_URL=https://mcp.example.com multi-account-google-mcp
```

起動できたかを確認する。`ok` と表示されれば成功。

```sh
curl -s http://127.0.0.1:8787/healthz
```

## 4. Cloudflare Tunnel で公開する

cloudflared を入れる。Cloudflare の公式パッケージ(https://pkg.cloudflare.com/)の手順に従って、apt リポジトリを追加してからインストールする。

```sh
apt-get install -y cloudflared
```

Cloudflare にログインする。表示された URL をブラウザで開き、公開に使うドメイン(例: `example.com`)を選ぶ。

```sh
cloudflared tunnel login
```

トンネルを作る。表示されるトンネル ID(UUID)と、認証情報ファイルのパス(`/root/.cloudflared/トンネルID.json`)を控えておく。

```sh
cloudflared tunnel create mymcp
```

公開ホスト名の DNS レコードを作る。

```sh
cloudflared tunnel route dns mymcp mcp.example.com
```

設定ファイル `/etc/cloudflared/config.yml` を、次の内容で作る。`TUNNEL_ID` は控えたトンネル ID に置き換える。
`path` の正規表現で、上の表のエンドポイントだけを通し、それ以外(`/healthz` を含む)は 404 にする。

```yaml
tunnel: TUNNEL_ID
credentials-file: /root/.cloudflared/TUNNEL_ID.json

ingress:
  - hostname: mcp.example.com
    path: ^/(mcp|authorize|owner-login|token|register|revoke|\.well-known/.*)$
    service: http://127.0.0.1:8787
  - service: http_status:404
```

cloudflared をサービスとして登録して起動する。

```sh
cloudflared service install
```

```sh
systemctl enable --now cloudflared
```

外から見えるかを確認する(手元の PC で実行)。JSON が返れば成功。

```sh
curl -s https://mcp.example.com/.well-known/oauth-authorization-server
```

## 5. Claude.ai に登録する

1. Claude.ai の「設定 → コネクタ → カスタムコネクタを追加」を開く
2. URL に `https://mcp.example.com/mcp` を入力する(**末尾の `/mcp` を忘れない**)
3. 「接続」を押すと、このサーバーのパスワード画面が開く。画面に `https://claude.ai` への送信と表示されていることを確認してから、オーナーパスワードを入力する
4. 接続できたら、Claude に「list_accounts を使ってアカウント一覧を出して」と頼んで確認する

Claude.ai のコールバック URL は `https://claude.ai/api/mcp/auth_callback` で、将来 `claude.com` に移る可能性があると案内されている。このサーバーは既定で両方のオリジンを許可している。ほかのクライアントを許可したい場合は、環境変数 `MAGM_HTTP_ALLOWED_REDIRECT_ORIGINS` にオリジンをカンマ区切りで指定する(ループバック `http://127.0.0.1` などは常に許可)。

## セキュリティ上の注意(design.md 8章)

- このサーバーは、登録した全 Google アカウントのトークンの保管庫になる。Composio が侵入されたのと同じことが起こりうる前提で運用する
- **鍵と store.json を同じ場所に置かない・一緒にバックアップしない**
- オーナーパスワードは、パスワードマネージャーで生成した長いものにする。入力画面は、IP ごとに15分で5回、全体で15分で20回失敗するとロックされる
- 心当たりのない接続先がパスワード画面に表示されたら、入力せずに閉じる
- 端末を紛失した、トークンが漏れたかもしれない、というときは、発行済みのトークンと登録クライアントをすべて無効にする。その後、Claude.ai でコネクタを接続し直す

```sh
sudo -u mymcp MAGM_DATA_DIR=/var/lib/mymcp MAGM_KEY_FILE=/etc/mymcp/master.key node /opt/multi-account-google-mcp/dist/cli.js http revoke-all
```

- MCP クライアント向けのトークンは `http-auth.json` に **SHA-256 ハッシュだけ** を保存している。アクセストークンの有効期限は1時間、リフレッシュトークンは30日で、使うたびに新しいものに替わる(ローテーション)。使用済みのリフレッシュトークンが再び使われたら、盗まれたとみなして同じ系列のトークンをすべて無効にする
- `http-auth.json` には、Claude.ai が登録したクライアントの `client_secret` が平文で入っている。これだけでは何もできない(パスワードでの認可とリフレッシュトークンが別に必要)が、ファイルは 0600 のまま保つ

## うまくいかないとき

| 症状 | 確認すること |
|---|---|
| 外からのアクセスが 403 になる | Host ヘッダーの検査で弾かれている。`MAGM_PUBLIC_URL` のホスト名と、cloudflared の `hostname` が一致しているか。cloudflared の `originRequest.httpHostHeader` で Host を書き換えていないか |
| Claude.ai で接続しても、すぐ認証エラーになる | URL の末尾が `/mcp` になっているか。`MAGM_PUBLIC_URL` が `https://` で始まり、パスを含んでいないか |
| パスワード画面で「Too many failed attempts」 | 15分待つ。サーバーを再起動すると失敗回数はリセットされる |
| ツールは動くが特定のアカウントだけ失敗する | 手元の PC で `mymcp account list` を実行し、status を確認する。`EXPIRED` なら手元で再認可し、store.json をサーバーへコピーし直す |

ログは `journalctl -u mymcp`(方法A)か `docker logs mymcp`(方法B)で見られる。トークンやパスワードはログに出さない。
