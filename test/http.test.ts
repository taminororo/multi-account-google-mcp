import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { createHttpApp, parsePublicUrl } from "../src/http/app.js";
import { readAuthState, setOwnerPassword, updateAuthState, revokeAllHttpTokens } from "../src/http/authState.js";
import { FailureLimiter } from "../src/http/rateLimit.js";
import { makeAccount, makeDeps, tmpDir } from "./helpers.js";

const HOST = "mcp.example.test";
const PUBLIC_URL = `https://${HOST}`;
const MCP_URL = `${PUBLIC_URL}/mcp`;
const PASSWORD = "correct horse battery staple";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
};

let statePath: string;
let app: Express;

async function setup(limiter?: FailureLimiter) {
  statePath = path.join(tmpDir(), "http-auth.json");
  await setOwnerPassword(statePath, PASSWORD);
  ({ app } = createHttpApp({
    deps: makeDeps([makeAccount("work")], {}),
    publicUrl: PUBLIC_URL,
    statePath,
    ...(limiter && { limiter }),
  }));
}

const get = (url: string) => request(app).get(url).set("Host", HOST);
const post = (url: string) => request(app).post(url).set("Host", HOST);

async function register(redirectUris = [CALLBACK]) {
  const res = await post("/register").send({
    redirect_uris: redirectUris,
    client_name: "Claude",
    token_endpoint_auth_method: "client_secret_post",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
  return res;
}

async function startAuthorize(clientId: string, challenge: string) {
  const qs = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st-123",
    resource: MCP_URL,
  });
  const res = await get(`/authorize?${qs}`);
  const requestId = /name="request_id" value="([^"]+)"/.exec(res.text)?.[1];
  return { res, requestId };
}

/** DCR → 認可 → トークン交換までを通す */
async function fullFlow() {
  const reg = await register();
  const client = reg.body as { client_id: string; client_secret: string };
  const { verifier, challenge } = pkce();
  const { requestId } = await startAuthorize(client.client_id, challenge);
  const login = await post("/owner-login").type("form").send({ request_id: requestId!, password: PASSWORD });
  const code = new URL(login.headers.location as string).searchParams.get("code")!;
  const token = await post("/token").type("form").send({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    client_id: client.client_id,
    client_secret: client.client_secret,
    redirect_uri: CALLBACK,
    resource: MCP_URL,
  });
  return { client, token: token.body as { access_token: string; refresh_token: string; expires_in: number } };
}

const mcp = (accessToken: string, body: object) =>
  post("/mcp")
    .set("Authorization", `Bearer ${accessToken}`)
    .set("Accept", "application/json, text/event-stream")
    .send(body);

const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
};

describe("HTTP transport + MCP authorization", () => {
  beforeEach(async () => {
    await setup();
  });

  it("serves authorization server and protected resource metadata", async () => {
    const as = await get("/.well-known/oauth-authorization-server");
    expect(as.status).toBe(200);
    expect(as.body).toMatchObject({
      issuer: `${PUBLIC_URL}/`,
      authorization_endpoint: `${PUBLIC_URL}/authorize`,
      token_endpoint: `${PUBLIC_URL}/token`,
      registration_endpoint: `${PUBLIC_URL}/register`,
      code_challenge_methods_supported: ["S256"],
    });
    const prm = await get("/.well-known/oauth-protected-resource/mcp");
    expect(prm.body).toMatchObject({ resource: MCP_URL, authorization_servers: [`${PUBLIC_URL}/`], scopes_supported: ["mcp"] });
  });

  it("rejects /mcp without a token and points to the resource metadata", async () => {
    const res = await post("/mcp").send(INIT);
    expect(res.status).toBe(401);
    expect(res.headers["www-authenticate"]).toContain(`resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("rejects requests whose Host is not the public host (DNS rebinding)", async () => {
    const res = await request(app).get("/healthz").set("Host", "evil.example");
    expect(res.status).toBe(403);
    expect((await get("/healthz")).text).toBe("ok");
  });

  it("only allows Claude.ai or loopback redirect URIs at registration", async () => {
    expect((await register(["https://attacker.example/cb"])).status).toBe(400);
    expect((await register(["http://evil.example/cb"])).status).toBe(400);
    expect((await register(["http://127.0.0.1:33418/callback"])).status).toBe(201);
    const ok = await register();
    expect(ok.status).toBe(201);
    expect(ok.body.client_secret_expires_at ?? 0).toBe(0);
  });

  it("shows the password page with the redirect origin and strict headers", async () => {
    const reg = await register();
    const { res, requestId } = await startAuthorize(reg.body.client_id, pkce().challenge);
    expect(res.status).toBe(200);
    expect(requestId).toBeTruthy();
    expect(res.text).toContain("https://claude.ai");
    expect(res.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("rejects a wrong password and an unknown request id", async () => {
    const reg = await register();
    const { requestId } = await startAuthorize(reg.body.client_id, pkce().challenge);
    const bad = await post("/owner-login").type("form").send({ request_id: requestId!, password: "wrong password!!" });
    expect(bad.status).toBe(401);
    expect(bad.headers.location).toBeUndefined();
    const forged = await post("/owner-login").type("form").send({ request_id: "forged", password: PASSWORD });
    expect(forged.status).toBe(400);
  });

  it("completes the full flow and serves MCP with the bearer token", async () => {
    const { token } = await fullFlow();
    expect(token.access_token).toBeTruthy();
    expect(token.refresh_token).toBeTruthy();
    expect(token.expires_in).toBe(3600);

    const init = await mcp(token.access_token, INIT);
    expect(init.status).toBe(200);
    expect(init.body.result.serverInfo.name).toBe("multi-account-google-mcp");

    const list = await mcp(token.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(list.status).toBe(200);
    expect(list.body.result.tools.map((t: { name: string }) => t.name)).toContain("list_accounts");

    const call = await mcp(token.access_token, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_accounts", arguments: {} } });
    expect(call.body.result.content[0].text).toContain("work@example.com");
  });

  it("never stores tokens in plaintext", async () => {
    const { token } = await fullFlow();
    const raw = fs.readFileSync(statePath, "utf8");
    expect(raw).not.toContain(token.access_token);
    expect(raw).not.toContain(token.refresh_token);
    expect(raw).not.toContain(PASSWORD);
    if (process.platform !== "win32") expect(fs.statSync(statePath).mode & 0o777).toBe(0o600);
  });

  it("rejects a wrong PKCE verifier and single-use codes", async () => {
    const reg = await register();
    const client = reg.body as { client_id: string; client_secret: string };
    const { verifier, challenge } = pkce();
    const { requestId } = await startAuthorize(client.client_id, challenge);
    const login = await post("/owner-login").type("form").send({ request_id: requestId!, password: PASSWORD });
    expect(login.status).toBe(302);
    const loc = new URL(login.headers.location as string);
    expect(loc.origin + loc.pathname).toBe(CALLBACK);
    expect(loc.searchParams.get("state")).toBe("st-123");
    const code = loc.searchParams.get("code")!;

    const base = { grant_type: "authorization_code", code, client_id: client.client_id, client_secret: client.client_secret, redirect_uri: CALLBACK };
    const wrong = await post("/token").type("form").send({ ...base, code_verifier: pkce().verifier });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe("invalid_grant");

    const ok = await post("/token").type("form").send({ ...base, code_verifier: verifier });
    expect(ok.status).toBe(200);
    const again = await post("/token").type("form").send({ ...base, code_verifier: verifier });
    expect(again.status).toBe(400);
  });

  it("rotates refresh tokens and revokes the family on reuse", async () => {
    const { client, token } = await fullFlow();
    const refresh = (rt: string) =>
      post("/token").type("form").send({ grant_type: "refresh_token", refresh_token: rt, client_id: client.client_id, client_secret: client.client_secret });

    const r1 = await refresh(token.refresh_token);
    expect(r1.status).toBe(200);
    expect(r1.body.refresh_token).not.toBe(token.refresh_token);
    expect((await mcp(r1.body.access_token, INIT)).status).toBe(200);

    // 使用済みのリフレッシュトークンを再利用 → 拒否され、系列全体(新しいトークンも)が無効になる
    expect((await refresh(token.refresh_token)).status).toBe(400);
    expect((await refresh(r1.body.refresh_token)).status).toBe(400);
    expect((await mcp(r1.body.access_token, INIT)).status).toBe(401);
  });

  it("rejects tampered and expired access tokens", async () => {
    const { token } = await fullFlow();
    expect((await mcp(`${token.access_token}x`, INIT)).status).toBe(401);

    // 期限を過去にする(updateAuthState は期限切れを掃除するので、ファイルを直接書き換える)
    const state = readAuthState(statePath);
    for (const t of state.accessTokens) t.expiresAt = 1;
    fs.writeFileSync(statePath, JSON.stringify(state));
    expect((await mcp(token.access_token, INIT)).status).toBe(401);
  });

  it("revokes tokens via /revoke and via the CLI helper", async () => {
    const a = await fullFlow();
    const rev = await post("/revoke").type("form").send({ token: a.token.refresh_token, client_id: a.client.client_id, client_secret: a.client.client_secret });
    expect(rev.status).toBe(200);
    expect((await mcp(a.token.access_token, INIT)).status).toBe(401);

    const b = await fullFlow();
    expect(revokeAllHttpTokens(statePath).accessTokens).toBeGreaterThan(0);
    expect((await mcp(b.token.access_token, INIT)).status).toBe(401);
  });

  it("returns 405 for GET /mcp (stateless server)", async () => {
    const { token } = await fullFlow();
    const res = await get("/mcp").set("Authorization", `Bearer ${token.access_token}`);
    expect(res.status).toBe(405);
  });
});

describe("rate limiting and configuration", () => {
  it("blocks password guessing after the per-IP limit", async () => {
    await setup(new FailureLimiter({ windowMs: 60_000, maxPerKey: 2, maxGlobal: 100 }));
    const reg = await register();
    const { requestId } = await startAuthorize(reg.body.client_id, pkce().challenge);
    const attempt = (password: string) => post("/owner-login").type("form").send({ request_id: requestId!, password });
    expect((await attempt("wrong-password-1")).status).toBe(401);
    expect((await attempt("wrong-password-2")).status).toBe(401);
    // 正しいパスワードでも、上限に達していれば止める
    expect((await attempt(PASSWORD)).status).toBe(429);
  });

  it("denies the request after 5 failed attempts on one authorization", async () => {
    await setup(new FailureLimiter({ windowMs: 60_000, maxPerKey: 100, maxGlobal: 100 }));
    const reg = await register();
    const { requestId } = await startAuthorize(reg.body.client_id, pkce().challenge);
    let last;
    for (let i = 0; i < 5; i++) last = await post("/owner-login").type("form").send({ request_id: requestId!, password: `wrong-password-${i}` });
    expect(last!.status).toBe(302);
    expect(new URL(last!.headers.location as string).searchParams.get("error")).toBe("access_denied");
  });

  it("requires an owner password and an https origin", async () => {
    const empty = path.join(tmpDir(), "none.json");
    expect(() => createHttpApp({ deps: makeDeps([], {}), publicUrl: PUBLIC_URL, statePath: empty })).toThrow(/set-password/);
    expect(() => parsePublicUrl("http://mcp.example.test")).toThrow(/https/);
    expect(() => parsePublicUrl("https://mcp.example.test/mcp")).toThrow(/without a path/);
    expect(parsePublicUrl("http://127.0.0.1:8787").href).toBe("http://127.0.0.1:8787/");
    await expect(setOwnerPassword(empty, "short")).rejects.toThrow(/at least/);
  });

  it("prunes expired tokens when writing state", async () => {
    const p = path.join(tmpDir(), "s.json");
    updateAuthState(p, (s) => {
      s.accessTokens.push({ hash: "h", clientId: "c", scopes: ["mcp"], resource: MCP_URL, expiresAt: 1, familyId: "f" });
    });
    expect(readAuthState(p).accessTokens).toEqual([]);
  });
});
