import http from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Express } from "express";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { APP_NAME, CLI_NAME } from "../config/paths.js";
import { UserFacingError } from "../errors.js";
import { createMcpServer } from "../server.js";
import type { ToolDeps } from "../tools/common.js";
import { log } from "../util/redact.js";
import { SCOPE, hasOwnerPassword } from "./authState.js";
import { OwnerAuthProvider } from "./provider.js";
import type { FailureLimiter } from "./rateLimit.js";

/**
 * Claude.ai のカスタムコネクタ向け HTTP サーバー(design.md 12章 ステップ4)。
 *
 * エンドポイント:
 *   POST /mcp                                      MCP(Streamable HTTP, ステートレス)。Bearer トークン必須
 *   GET  /.well-known/oauth-protected-resource/mcp  保護リソースのメタデータ(RFC 9728)
 *   GET  /.well-known/oauth-authorization-server    認可サーバーのメタデータ(RFC 8414)
 *   POST /register                                  動的クライアント登録(RFC 7591)
 *   GET  /authorize                                 オーナーパスワードの入力画面
 *   POST /owner-login                               パスワードの検証 → 認可コードを付けて redirect
 *   POST /token                                     認可コード / リフレッシュトークン → トークン
 *   POST /revoke                                    トークンの取り消し(RFC 7009)
 *   GET  /healthz                                   死活確認(中身は返さない)
 *
 * 管理用のエンドポイント(アカウント追加・パスワード変更など)は HTTP に出さない。管理は CLI だけで行う(design.md 8章)。
 *
 * セキュリティ上の前提:
 * - 既定で 127.0.0.1 に bind する。外部には Cloudflare Tunnel など手元から外へ張るトンネル経由で公開する
 * - Host ヘッダーを、公開 URL のホスト名とループバックだけに制限する(DNS リバインディング対策)
 * - `trust proxy` は loopback だけ。トンネル(cloudflared)が同じマシンで動く前提で、X-Forwarded-For を信じるのはそこからだけ
 */
export type HttpAppOptions = {
  deps: ToolDeps;
  /** 外から見える URL(issuer)。https 必須(ループバックのみ http 可)。例: https://mcp.example.net */
  publicUrl: string;
  /** http-auth.json のパス */
  statePath: string;
  /** DCR で許可する redirect_uri のオリジン。省略時は Claude.ai のみ(+ ループバック) */
  allowedRedirectOrigins?: string[];
  /** テスト用 */
  limiter?: FailureLimiter;
};

export type HttpApp = { app: Express; provider: OwnerAuthProvider; mcpUrl: URL; issuerUrl: URL };

const LOOPBACK_HOSTNAMES = ["localhost", "127.0.0.1", "[::1]"];

export function parsePublicUrl(publicUrl: string): URL {
  let u: URL;
  try {
    u = new URL(publicUrl);
  } catch {
    throw new UserFacingError(`Invalid public URL: ${publicUrl}`);
  }
  const loopback = LOOPBACK_HOSTNAMES.includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) {
    throw new UserFacingError(`The public URL must use https (got ${publicUrl}). Only loopback addresses may use http.`);
  }
  if (u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) {
    throw new UserFacingError(`The public URL must be an origin without a path, e.g. https://mcp.example.net (got ${publicUrl}).`);
  }
  return new URL(u.origin);
}

export function createHttpApp(opts: HttpAppOptions): HttpApp {
  const issuerUrl = parsePublicUrl(opts.publicUrl);
  const mcpUrl = new URL("/mcp", issuerUrl);
  if (!hasOwnerPassword(opts.statePath)) {
    throw new UserFacingError(`No owner password is set. Run \`${CLI_NAME} http set-password\` first.`);
  }

  const provider = new OwnerAuthProvider({
    statePath: opts.statePath,
    resourceUrl: mcpUrl,
    ...(opts.allowedRedirectOrigins && { allowedRedirectOrigins: opts.allowedRedirectOrigins }),
    ...(opts.limiter && { limiter: opts.limiter }),
  });

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", "loopback");
  app.use(hostHeaderValidation([...new Set([issuerUrl.hostname, ...LOOPBACK_HOSTNAMES])]));
  app.use((_req, res, next) => {
    res.set({ "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" });
    next();
  });

  app.get("/healthz", (_req, res) => {
    res.type("text/plain").send("ok");
  });

  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl,
      resourceServerUrl: mcpUrl,
      scopesSupported: [SCOPE],
      resourceName: APP_NAME,
      // client_secret の期限を切らない。期限切れにすると、Claude.ai が30日後に黙ってリフレッシュできなくなる
      clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
    }),
  );

  app.post("/owner-login", express.urlencoded({ extended: false, limit: "4kb" }), (req, res, next) => {
    provider.handleOwnerLogin(req.body ?? {}, req.ip ?? "unknown", res).catch(next);
  });

  const bearer = requireBearerAuth({
    verifier: provider,
    requiredScopes: [SCOPE],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
    expectedResource: mcpUrl,
  });

  // ステートレス: リクエストごとに McpServer とトランスポートを作る。
  // セッションを持たないので、複数インスタンスや再起動をまたいでも状態の食い違いが起きない
  app.post("/mcp", bearer, express.json({ limit: "1mb" }), async (req, res) => {
    const server = createMcpServer(opts.deps);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      log.error(`MCP request failed: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
    }
  });
  // ステートレスなので、GET(サーバーからの通知ストリーム)と DELETE(セッション終了)は提供しない
  app.all("/mcp", bearer, (_req, res) => {
    res
      .status(405)
      .set("Allow", "POST")
      .json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
  });

  app.use((_req, res) => {
    res.status(404).type("text/plain").send("Not found");
  });
  // エラーの詳細(スタック等)は応答に出さない
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    log.error(`HTTP error: ${err instanceof Error ? err.message : String(err)}`);
    if (!res.headersSent) res.status(500).type("text/plain").send("Internal server error");
  });

  return { app, provider, mcpUrl, issuerUrl };
}

export type StartHttpServerOptions = HttpAppOptions & {
  /** bind するアドレス。既定 127.0.0.1(トンネル経由で公開する前提) */
  host?: string;
  /** 既定 8787 */
  port?: number;
};

export async function startHttpServer(
  opts: StartHttpServerOptions,
): Promise<{ url: string; mcpUrl: string; close(): Promise<void> }> {
  const { app, mcpUrl } = createHttpApp(opts);
  const host = opts.host ?? "127.0.0.1";
  if (!LOOPBACK_HOSTNAMES.includes(host) && host !== "::1") {
    log.warn(`Binding to ${host}: the server is reachable from the network directly. Prefer 127.0.0.1 behind a tunnel.`);
  }
  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 8787, host, () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  const url = `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
  log.info(`${APP_NAME} HTTP listening on ${url} (public MCP URL: ${mcpUrl.href})`);
  return {
    url,
    mcpUrl: mcpUrl.href,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
