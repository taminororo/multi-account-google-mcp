import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { CodeChallengeMethod, OAuth2Client } from "google-auth-library";
import { UserFacingError } from "../../errors.js";

/**
 * 同意は1アカウントにつき1回にしたいので、ステップ1(Gmail読み取りのみ)でも全サービスのスコープをまとめて要求する
 * (design.md 7章「スコープ」)。
 */
export const GOOGLE_SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/calendar",
] as const;

/** これが無いと Gmail のツールが動かないスコープ */
export const REQUIRED_SCOPES = ["https://www.googleapis.com/auth/gmail.modify"] as const;

/**
 * 任意のスコープ: Gmail のフィルタ作成(design.md 10章)。
 * 同意画面に追加の権限が出るので、`account add --gmail-filters` のときだけ要求する
 */
export const GMAIL_FILTER_SCOPE = "https://www.googleapis.com/auth/gmail.settings.basic";

export type OAuthClientCredentials = { clientId: string; clientSecret: string };

export type AuthorizationResult = {
  email: string;
  refreshToken: string;
  /** 実際に許可されたスコープ。Google の同意画面では、利用者が個別にチェックを外せる */
  grantedScopes: string[];
};

const CALLBACK_HTML = (message: string) =>
  `<!doctype html><meta charset="utf-8"><title>${message}</title><p style="font-family:sans-serif">${message}</p>`;

/**
 * デスクトップアプリ向けの OAuth フロー(ループバック + PKCE)。
 *
 * 1. 127.0.0.1 の空きポートで一時的な HTTP サーバーを立てる
 * 2. ブラウザで Google の同意画面を開く
 * 3. Google が http://127.0.0.1:<port>/?code=... にリダイレクトしてくるのを受け取る
 * 4. code と PKCE の code_verifier をトークンに交換する
 */
export async function authorizeWithLoopback(
  creds: OAuthClientCredentials,
  opts: {
    openUrl: (url: string) => void;
    loginHint?: string | undefined;
    timeoutMs?: number;
    extraScopes?: readonly string[] | undefined;
  },
): Promise<AuthorizationResult> {
  const server = http.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  try {
    const { port } = server.address() as AddressInfo;
    const redirectUri = `http://127.0.0.1:${port}`;
    const client = new OAuth2Client({ clientId: creds.clientId, clientSecret: creds.clientSecret, redirectUri });
    const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync();
    // state: 別のサイトから偽のコールバックを送り込まれるのを防ぐ乱数
    const state = randomBytes(16).toString("hex");

    const authUrl = client.generateAuthUrl({
      access_type: "offline", // リフレッシュトークンを受け取る
      prompt: "consent", // 再認可でも必ずリフレッシュトークンを返させる
      scope: [...GOOGLE_SCOPES, ...(opts.extraScopes ?? [])],
      state,
      code_challenge: codeChallenge!,
      code_challenge_method: CodeChallengeMethod.S256,
      ...(opts.loginHint && { login_hint: opts.loginHint }),
    });

    const codePromise = waitForAuthorizationCode(server, state, opts.timeoutMs ?? 5 * 60_000);
    opts.openUrl(authUrl);
    const code = await codePromise;

    const { tokens } = await client.getToken({ code, codeVerifier, redirect_uri: redirectUri });
    if (!tokens.refresh_token) {
      throw new UserFacingError("Google did not return a refresh token. Try again; if it persists, remove this app at https://myaccount.google.com/permissions and retry.");
    }
    if (!tokens.id_token) throw new UserFacingError("Google did not return an ID token (is the 'openid' scope allowed?).");

    const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: creds.clientId });
    const email = ticket.getPayload()?.email;
    if (!email) throw new UserFacingError("Could not determine the account's email address.");

    return {
      email,
      refreshToken: tokens.refresh_token,
      grantedScopes: (tokens.scope ?? "").split(" ").filter(Boolean),
    };
  } finally {
    // ブラウザは完了画面を受け取った後も keep-alive の接続を開いたままにする。
    // close() だけだとその接続が切れるまで待ち続け、CLI が終了しないため、残った接続も切る
    server.close();
    server.closeAllConnections();
  }
}

function waitForAuthorizationCode(server: http.Server, expectedState: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new UserFacingError(`Timed out waiting for Google sign-in (${Math.round(timeoutMs / 1000)} s).`));
    }, timeoutMs);

    server.on("request", (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/") {
        res.writeHead(404, { Connection: "close" }).end();
        return;
      }
      const finish = (status: number, message: string, outcome: () => void) => {
        res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", Connection: "close" }).end(CALLBACK_HTML(message));
        clearTimeout(timer);
        outcome();
      };

      const error = url.searchParams.get("error");
      if (error) {
        finish(400, "認可がキャンセルされました。ターミナルに戻ってください。", () =>
          reject(new UserFacingError(`Authorization was not granted (${error}).`)),
        );
        return;
      }
      if (url.searchParams.get("state") !== expectedState) {
        finish(400, "不正なリクエストです(state が一致しません)。", () =>
          reject(new UserFacingError("OAuth state mismatch. Please run the command again.")),
        );
        return;
      }
      const code = url.searchParams.get("code");
      if (!code) {
        finish(400, "認可コードがありません。", () => reject(new UserFacingError("No authorization code in callback.")));
        return;
      }
      finish(200, "認可が完了しました。このタブを閉じて、ターミナルに戻ってください。", () => resolve(code));
    });
  });
}

/** Google 側でトークンを取り消す。`account remove` でローカルを消す前に呼ぶ(design.md 8章) */
export async function revokeRefreshToken(creds: OAuthClientCredentials, refreshToken: string): Promise<void> {
  const client = new OAuth2Client({ clientId: creds.clientId, clientSecret: creds.clientSecret });
  await client.revokeToken(refreshToken);
}
