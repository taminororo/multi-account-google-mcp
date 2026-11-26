import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { z } from "zod";
import type { Paths } from "../config/paths.js";
import { UserFacingError } from "../errors.js";

/**
 * HTTP モード(Claude.ai カスタムコネクタ)の認可状態を保存するファイル。
 *
 * store.json(Google のトークン)とは別ファイルにしている。理由:
 * - HTTP サーバーはトークン発行のたびにこのファイルを書く。store.json を書くのは原則 CLI だけ、という方針を崩さないため
 * - MCP クライアント向けのトークンと Google のトークンは、漏れたときの影響範囲が違うので混ぜない
 *
 * 保存するもの:
 * - オーナーパスワードの scrypt ハッシュ(平文は保存しない)
 * - 動的クライアント登録(DCR)で登録されたクライアント。client_secret は SDK が平文で比較するため平文で持つ。
 *   client_secret だけでは何もできない(オーナーパスワードでの認可とリフレッシュトークンが別に必要)
 * - アクセストークン・リフレッシュトークンの SHA-256 ハッシュ(トークン本体は保存しない)
 */

export const SCOPE = "mcp";

const ClientSchema = z
  .object({
    client_id: z.string(),
    redirect_uris: z.array(z.string()),
  })
  .passthrough();
export type StoredClient = z.infer<typeof ClientSchema>;

const TokenRecordSchema = z.object({
  /** SHA-256(トークン) の hex */
  hash: z.string(),
  clientId: z.string(),
  scopes: z.array(z.string()),
  resource: z.string(),
  /** UNIX 秒 */
  expiresAt: z.number(),
  /** 同じ認可から続くリフレッシュトークンの系列。再利用を検知したら系列ごと無効にする */
  familyId: z.string(),
});
export type TokenRecord = z.infer<typeof TokenRecordSchema>;

const RefreshRecordSchema = TokenRecordSchema.extend({
  /** ローテーション済み(使用済み)なら、その時刻。使用済みのトークンが再び来たら漏洩とみなす */
  rotatedAt: z.number().optional(),
});
export type RefreshRecord = z.infer<typeof RefreshRecordSchema>;

const OwnerSchema = z.object({
  salt: z.string(),
  hash: z.string(),
  N: z.number().int(),
  r: z.number().int(),
  p: z.number().int(),
  updatedAt: z.string(),
});

const AuthStateSchema = z.object({
  version: z.literal(1),
  owner: OwnerSchema.optional(),
  clients: z.array(ClientSchema),
  accessTokens: z.array(TokenRecordSchema),
  refreshTokens: z.array(RefreshRecordSchema),
});
export type AuthState = z.infer<typeof AuthStateSchema>;

export function defaultHttpStatePath(paths: Paths): string {
  return path.join(paths.dataDir, "http-auth.json");
}

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
export const newToken = () => randomBytes(32).toString("base64url");
export const nowSeconds = () => Math.floor(Date.now() / 1000);

function emptyState(): AuthState {
  return { version: 1, clients: [], accessTokens: [], refreshTokens: [] };
}

/** 毎回ファイルを読み直す(CLI がパスワードを変えたり全トークンを失効させたりしても、サーバーの再起動が要らない) */
export function readAuthState(file: string): AuthState {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
    throw err;
  }
  const parsed = AuthStateSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new UserFacingError(`HTTP auth state file ${file} is invalid.`);
  return parsed.data;
}

/** 読み直す → 変更 → 期限切れを掃除 → 一時ファイルに書いて rename(Store.writeAtomic と同じ方式) */
export function updateAuthState<T>(file: string, fn: (state: AuthState) => T): T {
  const state = readAuthState(file);
  const result = fn(state);
  const now = nowSeconds();
  state.accessTokens = state.accessTokens.filter((t) => t.expiresAt > now);
  state.refreshTokens = state.refreshTokens.filter((t) => t.expiresAt > now);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(AuthStateSchema.parse(state), null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
  return result;
}

// ---------- オーナーパスワード ----------

export const MIN_PASSWORD_LENGTH = 12;
/** scrypt のコスト。N=2^15 で 1 回あたり数十ミリ秒(総当たりを遅くする) */
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, keylen: 32 } as const;

function scrypt(password: string, salt: Buffer, keylen: number, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCb(password, salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

const scryptOptions = (N: number, r: number, p: number): ScryptOptions => ({ N, r, p, maxmem: 256 * N * r });

export async function setOwnerPassword(file: string, password: string): Promise<void> {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new UserFacingError(`The owner password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, SCRYPT.keylen, scryptOptions(SCRYPT.N, SCRYPT.r, SCRYPT.p));
  updateAuthState(file, (state) => {
    state.owner = {
      salt: salt.toString("base64"),
      hash: hash.toString("base64"),
      N: SCRYPT.N,
      r: SCRYPT.r,
      p: SCRYPT.p,
      updatedAt: new Date().toISOString(),
    };
  });
}

export function hasOwnerPassword(file: string): boolean {
  return readAuthState(file).owner !== undefined;
}

export async function verifyOwnerPassword(file: string, password: string): Promise<boolean> {
  const owner = readAuthState(file).owner;
  if (!owner) return false;
  const expected = Buffer.from(owner.hash, "base64");
  const actual = await scrypt(password, Buffer.from(owner.salt, "base64"), expected.length, scryptOptions(owner.N, owner.r, owner.p));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** 発行済みのアクセストークン・リフレッシュトークンをすべて無効にする(端末の紛失時など)。登録クライアントも消す */
export function revokeAllHttpTokens(file: string): { accessTokens: number; refreshTokens: number; clients: number } {
  return updateAuthState(file, (state) => {
    const counts = {
      accessTokens: state.accessTokens.length,
      refreshTokens: state.refreshTokens.length,
      clients: state.clients.length,
    };
    state.accessTokens = [];
    state.refreshTokens = [];
    state.clients = [];
    return counts;
  });
}
