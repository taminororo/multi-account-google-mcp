import { OAuth2Client } from "google-auth-library";
import { google, type calendar_v3, type drive_v3, type gmail_v1 } from "googleapis";
import type { Store } from "../../store/store.js";
import type { Account } from "../../store/schema.js";
import { log } from "../../util/redact.js";

/**
 * アカウントごとの認証済み Google API クライアントを作る。
 *
 * OAuth2Client はアカウントの id ごとにキャッシュする。キャッシュしておけば、
 * google-auth-library がアクセストークンをメモリに持ち続け、期限切れのときだけ自動でリフレッシュする。
 * アカウントを削除して同じエイリアスで追加し直した場合は id が変わるので、古いクライアントは使われない。
 */
export class GoogleClientFactory {
  private readonly cache = new Map<string, OAuth2Client>();

  constructor(private readonly store: Store) {}

  authFor(account: Account): OAuth2Client {
    const cached = this.cache.get(account.id);
    if (cached) return cached;

    const creds = this.store.getOAuthClient(account.oauthClientId);
    const token = this.store.getToken(account.alias);
    const client = new OAuth2Client({ clientId: creds.clientId, clientSecret: creds.clientSecret });
    client.setCredentials({ refresh_token: token.refreshToken });

    // Google がリフレッシュトークンを新しくしたときだけ保存し直す。
    // アクセストークンは保存しない(ストアに書くのを CLI だけにして、複数プロセスの書き込み競合を避けるため)
    client.on("tokens", (tokens) => {
      if (tokens.refresh_token && tokens.refresh_token !== token.refreshToken) {
        try {
          this.store.setToken(account.alias, { refreshToken: tokens.refresh_token, scope: tokens.scope ?? token.scope });
          token.refreshToken = tokens.refresh_token;
        } catch (err) {
          log.error(`Failed to persist rotated refresh token for '${account.alias}': ${String(err)}`);
        }
      }
    });

    this.cache.set(account.id, client);
    return client;
  }

  gmailFor(account: Account): gmail_v1.Gmail {
    return google.gmail({ version: "v1", auth: this.authFor(account) });
  }

  driveFor(account: Account): drive_v3.Drive {
    return google.drive({ version: "v3", auth: this.authFor(account) });
  }

  calendarFor(account: Account): calendar_v3.Calendar {
    return google.calendar({ version: "v3", auth: this.authFor(account) });
  }
}
