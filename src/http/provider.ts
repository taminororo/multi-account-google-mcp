import { randomBytes, randomUUID } from "node:crypto";
import type { Response } from "express";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { log } from "../util/redact.js";
import {
  SCOPE,
  hashToken,
  newToken,
  nowSeconds,
  readAuthState,
  updateAuthState,
  verifyOwnerPassword,
  type StoredClient,
} from "./authState.js";
import { FailureLimiter } from "./rateLimit.js";
import { renderLoginPage } from "./loginPage.js";

/** Claude.ai のカスタムコネクタが使うコールバック(claude.com に移る可能性があると案内されているので両方許可) */
export const DEFAULT_ALLOWED_REDIRECT_ORIGINS = ["https://claude.ai", "https://claude.com"];

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const PENDING_TTL_MS = 10 * 60_000;
const CODE_TTL_MS = 60_000;
const MAX_PENDING = 100;
const MAX_CLIENTS = 100;
const MAX_ATTEMPTS_PER_PENDING = 5;

export type OwnerAuthProviderOptions = {
  statePath: string;
  /** トークンの audience にする MCP エンドポイントの URL(例: https://mcp.example.net/mcp) */
  resourceUrl: URL;
  /**
   * DCR で登録できる redirect_uri のオリジン。ループバック(http://127.0.0.1 / localhost / [::1])は常に許可。
   * 省略時は DEFAULT_ALLOWED_REDIRECT_ORIGINS。["*"] なら任意の https を許可
   */
  allowedRedirectOrigins?: string[];
  limiter?: FailureLimiter;
  /** テスト用 */
  now?: () => number;
};

type Pending = {
  clientId: string;
  clientName: string;
  params: AuthorizationParams;
  resource: string;
  scopes: string[];
  createdAt: number;
  attempts: number;
};

type CodeRecord = {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  resource: string;
  expiresAt: number;
};

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** 末尾のスラッシュとフラグメントを除いて比べる(SDK の requireBearerAuth と同じ規則) */
const comparable = (u: string) => {
  const noHash = u.split("#")[0] ?? u;
  return noHash.replace(/\/$/, "");
};

/**
 * オーナー1人だけが使う認可サーバー。
 *
 * 流れ:
 * 1. MCP クライアント(Claude.ai)が /register で自分を登録する(DCR)
 * 2. /authorize に来たら、SDK が client_id と redirect_uri を検証した後で authorize() が呼ばれる。
 *    ここでオーナーパスワードの入力画面を返す。保留中の認可リクエストは推測できない ID で覚えておき、
 *    その ID をフォームの hidden に入れる(この ID がそのまま CSRF 対策になる。ID を知らない第三者はフォームを送れない)
 * 3. /owner-login にパスワードが送られたら検証し、認可コードを発行して redirect_uri に戻す
 * 4. /token で認可コード(+ PKCE)をトークンに交換する。PKCE の検証は SDK が行う
 */
export class OwnerAuthProvider implements OAuthServerProvider {
  private readonly pending = new Map<string, Pending>();
  private readonly codes = new Map<string, CodeRecord>();
  private readonly limiter: FailureLimiter;
  private readonly now: () => number;
  private readonly allowedOrigins: string[];

  constructor(private readonly opts: OwnerAuthProviderOptions) {
    this.now = opts.now ?? Date.now;
    this.limiter = opts.limiter ?? new FailureLimiter({ windowMs: 15 * 60_000, maxPerKey: 5, maxGlobal: 20 });
    this.allowedOrigins = opts.allowedRedirectOrigins ?? DEFAULT_ALLOWED_REDIRECT_ORIGINS;
  }

  // ---------- クライアント登録 ----------

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (clientId) =>
        readAuthState(this.opts.statePath).clients.find((c) => c.client_id === clientId) as
          | OAuthClientInformationFull
          | undefined,
      registerClient: (client) => {
        for (const uri of client.redirect_uris) {
          if (!this.isAllowedRedirect(uri)) {
            throw new InvalidClientMetadataError(`redirect_uri is not allowed by this server: ${uri}`);
          }
        }
        const full = client as OAuthClientInformationFull;
        updateAuthState(this.opts.statePath, (state) => {
          if (state.clients.length >= MAX_CLIENTS) {
            // 古いクライアントから消す(DCR は誰でも呼べるので、ファイルが際限なく育たないようにする)
            state.clients.shift();
          }
          state.clients.push(full as StoredClient);
        });
        return full;
      },
    };
  }

  private isAllowedRedirect(uri: string): boolean {
    let u: URL;
    try {
      u = new URL(uri);
    } catch {
      return false;
    }
    if (u.hash) return false;
    if (u.protocol === "http:") return LOOPBACK.has(u.hostname);
    if (u.protocol !== "https:") return false;
    if (LOOPBACK.has(u.hostname)) return true;
    return this.allowedOrigins.includes("*") || this.allowedOrigins.includes(u.origin);
  }

  // ---------- 認可(パスワード画面) ----------

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const scopes = params.scopes?.filter(Boolean).length ? params.scopes.filter(Boolean) : [SCOPE];
    if (scopes.some((s) => s !== SCOPE)) throw new InvalidScopeError(`Only the '${SCOPE}' scope is supported.`);
    // resource(RFC 8707)は、この MCP エンドポイント(またはそのオリジン)だけを受け付ける。トークンは常に MCP の URL に結び付ける
    if (params.resource) {
      const r = comparable(params.resource.href);
      if (r !== comparable(this.opts.resourceUrl.href) && r !== comparable(this.opts.resourceUrl.origin)) {
        throw new InvalidTargetError("Unknown resource.");
      }
    }

    this.prunePending();
    if (this.pending.size >= MAX_PENDING) {
      const oldest = this.pending.keys().next().value;
      if (oldest) this.pending.delete(oldest);
    }
    const requestId = randomBytes(32).toString("base64url");
    this.pending.set(requestId, {
      clientId: client.client_id,
      clientName: client.client_name ?? client.client_id,
      params,
      resource: this.opts.resourceUrl.href,
      scopes,
      createdAt: this.now(),
      attempts: 0,
    });
    this.sendLoginPage(res, requestId);
  }

  private sendLoginPage(res: Response, requestId: string, error?: string, status = 200): void {
    const p = this.pending.get(requestId);
    if (!p) {
      res.status(400).type("text/plain").send("This sign-in request has expired. Start again from your MCP client.");
      return;
    }
    const redirectOrigin = new URL(p.params.redirectUri).origin;
    res
      .status(status)
      .set({
        "Cache-Control": "no-store",
        // form-action に redirect 先を含めるのは、Chrome がフォーム送信後のリダイレクト先にも form-action を適用するため
        "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${redirectOrigin}; frame-ancestors 'none'; base-uri 'none'`,
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
      })
      .type("html")
      .send(renderLoginPage({ requestId, clientName: p.clientName, redirectOrigin, error }));
  }

  /**
   * /owner-login の POST を処理する。成功したら認可コード付きで redirect_uri へリダイレクトする。
   * `ip` はレート制限のキー。
   */
  async handleOwnerLogin(body: { request_id?: unknown; password?: unknown }, ip: string, res: Response): Promise<void> {
    const requestId = typeof body.request_id === "string" ? body.request_id : "";
    const password = typeof body.password === "string" ? body.password : "";
    this.prunePending();
    const p = this.pending.get(requestId);
    if (!p) {
      res.status(400).type("text/plain").send("This sign-in request has expired. Start again from your MCP client.");
      return;
    }
    if (this.limiter.isBlocked(ip)) {
      log.warn(`Owner login blocked by rate limit (ip=${ip})`);
      this.sendLoginPage(res, requestId, "Too many failed attempts. Wait 15 minutes and try again.", 429);
      return;
    }

    const ok = password.length > 0 && (await verifyOwnerPassword(this.opts.statePath, password));
    if (!ok) {
      this.limiter.recordFailure(ip);
      p.attempts++;
      log.warn(`Owner login failed (ip=${ip}, attempt ${p.attempts})`);
      if (p.attempts >= MAX_ATTEMPTS_PER_PENDING) {
        this.pending.delete(requestId);
        const url = new URL(p.params.redirectUri);
        url.searchParams.set("error", "access_denied");
        url.searchParams.set("error_description", "Too many failed attempts");
        if (p.params.state) url.searchParams.set("state", p.params.state);
        res.redirect(302, url.href);
        return;
      }
      this.sendLoginPage(res, requestId, "Wrong password.", 401);
      return;
    }

    // 1回限り: パスワードが通った保留リクエストは消す
    this.pending.delete(requestId);
    const code = newToken();
    this.codes.set(code, {
      clientId: p.clientId,
      redirectUri: p.params.redirectUri,
      codeChallenge: p.params.codeChallenge,
      scopes: p.scopes,
      resource: p.resource,
      expiresAt: this.now() + CODE_TTL_MS,
    });
    log.info(`Owner authorized client '${p.clientName}'`);
    const url = new URL(p.params.redirectUri);
    url.searchParams.set("code", code);
    if (p.params.state) url.searchParams.set("state", p.params.state);
    res.redirect(302, url.href);
  }

  private prunePending(): void {
    const now = this.now();
    for (const [id, p] of this.pending) if (now - p.createdAt > PENDING_TTL_MS) this.pending.delete(id);
    for (const [c, r] of this.codes) if (r.expiresAt <= now) this.codes.delete(c);
  }

  // ---------- トークン ----------

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return this.lookupCode(client, code).codeChallenge;
  }

  private lookupCode(client: OAuthClientInformationFull, code: string): CodeRecord {
    this.prunePending();
    const rec = this.codes.get(code);
    if (!rec || rec.clientId !== client.client_id) throw new InvalidGrantError("Invalid authorization code.");
    return rec;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const rec = this.lookupCode(client, code);
    this.codes.delete(code); // 1回限り
    if (redirectUri !== undefined && redirectUri !== rec.redirectUri) throw new InvalidGrantError("redirect_uri mismatch.");
    if (resource && !this.isOurResource(resource)) throw new InvalidTargetError("Unknown resource.");
    return this.issueTokens(client.client_id, rec.scopes, rec.resource, randomUUID());
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    if (resource && !this.isOurResource(resource)) throw new InvalidTargetError("Unknown resource.");
    const hash = hashToken(refreshToken);
    const now = nowSeconds();

    const outcome = updateAuthState(this.opts.statePath, (state) => {
      const rec = state.refreshTokens.find((t) => t.hash === hash);
      if (!rec || rec.clientId !== client.client_id || rec.expiresAt <= now) return { kind: "invalid" as const };
      if (rec.rotatedAt !== undefined) {
        // 使用済みのリフレッシュトークンがまた来た = 盗まれた可能性がある。系列ごと無効にする(OAuth 2.1 の推奨)
        state.refreshTokens = state.refreshTokens.filter((t) => t.familyId !== rec.familyId);
        state.accessTokens = state.accessTokens.filter((t) => t.familyId !== rec.familyId);
        return { kind: "reused" as const };
      }
      rec.rotatedAt = now;
      // 使用済みの記録は元の期限まで残す(再利用の検知に使う)
      return { kind: "ok" as const, rec: { ...rec } };
    });

    if (outcome.kind === "reused") {
      log.warn(`Refresh token reuse detected for client ${client.client_id}; revoked the token family.`);
      throw new InvalidGrantError("Invalid refresh token.");
    }
    if (outcome.kind === "invalid") throw new InvalidGrantError("Invalid refresh token.");

    const granted = scopes?.length ? scopes : outcome.rec.scopes;
    if (granted.some((s) => !outcome.rec.scopes.includes(s))) throw new InvalidScopeError("Requested scope exceeds the grant.");
    return this.issueTokens(client.client_id, granted, outcome.rec.resource, outcome.rec.familyId);
  }

  private issueTokens(clientId: string, scopes: string[], resource: string, familyId: string): OAuthTokens {
    const accessToken = newToken();
    const refreshToken = newToken();
    const now = nowSeconds();
    updateAuthState(this.opts.statePath, (state) => {
      state.accessTokens.push({
        hash: hashToken(accessToken),
        clientId,
        scopes,
        resource,
        expiresAt: now + ACCESS_TOKEN_TTL_SECONDS,
        familyId,
      });
      state.refreshTokens.push({
        hash: hashToken(refreshToken),
        clientId,
        scopes,
        resource,
        expiresAt: now + REFRESH_TOKEN_TTL_SECONDS,
        familyId,
      });
    });
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    };
  }

  private isOurResource(resource: URL): boolean {
    const r = comparable(resource.href);
    return r === comparable(this.opts.resourceUrl.href) || r === comparable(this.opts.resourceUrl.origin);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const hash = hashToken(token);
    const rec = readAuthState(this.opts.statePath).accessTokens.find((t) => t.hash === hash);
    if (!rec || rec.expiresAt <= nowSeconds()) throw new InvalidTokenError("Invalid or expired access token.");
    return { token, clientId: rec.clientId, scopes: rec.scopes, expiresAt: rec.expiresAt, resource: new URL(rec.resource) };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const hash = hashToken(request.token);
    updateAuthState(this.opts.statePath, (state) => {
      const refresh = state.refreshTokens.find((t) => t.hash === hash && t.clientId === client.client_id);
      if (refresh) {
        // リフレッシュトークンを取り消したら、同じ系列のアクセストークンも無効にする
        state.refreshTokens = state.refreshTokens.filter((t) => t.familyId !== refresh.familyId);
        state.accessTokens = state.accessTokens.filter((t) => t.familyId !== refresh.familyId);
        return;
      }
      state.accessTokens = state.accessTokens.filter((t) => !(t.hash === hash && t.clientId === client.client_id));
    });
  }
}
