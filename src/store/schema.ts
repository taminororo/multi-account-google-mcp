import { z } from "zod";
import { EncryptedBlobSchema } from "../crypto/aes.js";

/** "all" と "group:" はアカウント指定の予約語なので、エイリアスに使えない */
export const RESERVED_ALIASES = ["all"] as const;

export const AliasSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "alias must be 1-32 chars of a-z, 0-9, '_' or '-', starting with a letter or digit")
  .refine((a) => !(RESERVED_ALIASES as readonly string[]).includes(a), { message: "alias 'all' is reserved" });

export const GroupNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "group name must be 1-32 chars of a-z, 0-9, '_' or '-'");

export const PermissionLevelSchema = z.enum(["read", "write"]);
export type PermissionLevel = z.infer<typeof PermissionLevelSchema>;

export const ServiceSchema = z.enum(["gmail", "drive", "calendar"]);
export type Service = z.infer<typeof ServiceSchema>;

export const PermissionsSchema = z.object({
  gmail: PermissionLevelSchema,
  drive: PermissionLevelSchema,
  calendar: PermissionLevelSchema,
});
export type Permissions = z.infer<typeof PermissionsSchema>;

export const AccountStatusSchema = z.enum(["active", "expired", "revoked"]);
export type AccountStatus = z.infer<typeof AccountStatusSchema>;

/** design.md 6章の Account。トークンは含まない(ツール結果や一覧にそのまま出してよい形) */
export const AccountSchema = z.object({
  /** 変更されない内部ID。暗号文の AAD に使う(エイリアスを将来リネームしても再暗号化が要らない) */
  id: z.string().min(1),
  alias: AliasSchema,
  email: z.string().min(1),
  description: z.string().optional(),
  groups: z.array(GroupNameSchema),
  permissions: PermissionsSchema,
  status: AccountStatusSchema,
  /** どの OAuth クライアントで認可したか。未確認アプリの100ユーザー上限を超えたらクライアントを分けるため */
  oauthClientId: z.string().min(1),
  createdAt: z.string(),
  lastUsedAt: z.string().optional(),
});
export type Account = z.infer<typeof AccountSchema>;

export const StoredAccountSchema = AccountSchema.extend({
  token: EncryptedBlobSchema,
});
export type StoredAccount = z.infer<typeof StoredAccountSchema>;

/** 暗号化前のトークン。アクセストークンはメモリ上だけで扱い、保存しない */
export const StoredTokenSchema = z.object({
  refreshToken: z.string().min(1),
  scope: z.string(),
});
export type StoredToken = z.infer<typeof StoredTokenSchema>;

export const OAuthClientSchema = z.object({
  id: z.string().min(1),
  clientId: z.string().min(1),
  clientSecret: EncryptedBlobSchema,
  createdAt: z.string(),
});
export type OAuthClientRecord = z.infer<typeof OAuthClientSchema>;

export const SettingsSchema = z.object({
  /** account 省略時に使うエイリアス。未設定なら省略はエラー */
  defaultAccount: z.string().optional(),
  /** 複数アカウントへの同時実行数 */
  concurrency: z.number().int().min(1).max(50).default(5),
  /** アカウントごとのタイムアウト */
  perAccountTimeoutMs: z.number().int().min(1000).default(20_000),
});
export type Settings = z.infer<typeof SettingsSchema>;

export const StoreFileSchema = z.object({
  version: z.literal(1),
  settings: SettingsSchema,
  oauthClients: z.array(OAuthClientSchema),
  accounts: z.array(StoredAccountSchema),
});
export type StoreFile = z.infer<typeof StoreFileSchema>;

export function emptyStore(): StoreFile {
  return { version: 1, settings: SettingsSchema.parse({}), oauthClients: [], accounts: [] };
}
