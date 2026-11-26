import os from "node:os";
import path from "node:path";

/** プロジェクト名・CLI名は未決(design.md 14章)。変更はこのファイルだけで済むようにしておく */
export const APP_NAME = "multi-account-google-mcp";
export const CLI_NAME = "mymcp";
export const ENV_PREFIX = "MAGM";

export const ENV = {
  /** base64 の 32 バイト鍵。設定されていれば鍵ファイルより優先する */
  encryptionKey: `${ENV_PREFIX}_ENCRYPTION_KEY`,
  keyFile: `${ENV_PREFIX}_KEY_FILE`,
  dataDir: `${ENV_PREFIX}_DATA_DIR`,
  /** `oauth setup` を非対話で実行するとき用。シークレットをコマンド引数に書くとシェル履歴に残るため環境変数で渡す */
  oauthClientId: `${ENV_PREFIX}_OAUTH_CLIENT_ID`,
  oauthClientSecret: `${ENV_PREFIX}_OAUTH_CLIENT_SECRET`,
  /** HTTP モード(Claude.ai 用)の公開 URL。例: https://mcp.example.com */
  publicUrl: `${ENV_PREFIX}_PUBLIC_URL`,
  httpHost: `${ENV_PREFIX}_HTTP_HOST`,
  httpPort: `${ENV_PREFIX}_HTTP_PORT`,
  /** 動的クライアント登録で許すリダイレクト先のオリジン(カンマ区切り) */
  httpAllowedRedirectOrigins: `${ENV_PREFIX}_HTTP_ALLOWED_REDIRECT_ORIGINS`,
} as const;

export type Paths = {
  /** store.json を置くディレクトリ */
  dataDir: string;
  storeFile: string;
  /**
   * 暗号鍵ファイル。dataDir とは別のディレクトリに置く。
   * ~/.config を dotfiles リポジトリで同期している人が、トークンと鍵を一緒に公開してしまうのを防ぐため。
   */
  keyFile: string;
};

export function resolvePaths(env: NodeJS.ProcessEnv = process.env): Paths {
  const home = os.homedir();
  const configHome = env.XDG_CONFIG_HOME || path.join(home, ".config");
  const dataHome = env.XDG_DATA_HOME || path.join(home, ".local", "share");
  const dataDir = env[ENV.dataDir] || path.join(configHome, APP_NAME);
  const keyFile = env[ENV.keyFile] || path.join(dataHome, APP_NAME, "master.key");
  return { dataDir, storeFile: path.join(dataDir, "store.json"), keyFile };
}
