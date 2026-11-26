import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { CLI_NAME } from "../config/paths.js";
import { decrypt, encrypt } from "../crypto/aes.js";
import { UserFacingError } from "../errors.js";
import {
  type AccountStatus,
  StoreFileSchema,
  StoredTokenSchema,
  emptyStore,
  type Account,
  type Settings,
  type StoreFile,
  type StoredToken,
} from "./schema.js";

export type NewAccount = Omit<Account, "id" | "createdAt" | "status" | "lastUsedAt">;

/**
 * 暗号化JSONによるストア(design.md「保管方式の決定」を参照)。
 *
 * - メタデータ(エイリアス・メールアドレス等)は平文、トークンとクライアントシークレットだけ AES-256-GCM で暗号化する
 * - 書き込みは「読み直す → 変更 → 一時ファイルに書く → rename」。rename は同じファイルシステム上で原子的なので、
 *   書き込み途中で落ちても store.json が壊れない
 * - 書き込むのは原則 CLI だけ。MCP サーバーはリフレッシュトークンが変わったときだけ書く
 * - 毎回ファイルを読み直すので、サーバー起動中に CLI でアカウントを追加しても再起動は不要
 */
export class Store {
  /** 鍵は使うときに初めて読む。`account list` のように復号が要らない操作は鍵なしで動く */
  constructor(
    readonly file: string,
    private readonly getKey: () => Buffer,
  ) {}

  exists(): boolean {
    return fs.existsSync(this.file);
  }

  /** 空のストアを作る。既にあれば何もしない */
  initIfMissing(): { created: boolean } {
    if (this.exists()) return { created: false };
    this.writeAtomic(emptyStore());
    return { created: true };
  }

  read(): StoreFile {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, "utf8");
    } catch {
      throw new UserFacingError(`Store not found at ${this.file}. Run \`${CLI_NAME} init\` first.`);
    }
    const parsed = StoreFileSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      throw new UserFacingError(`Store file ${this.file} is invalid: ${parsed.error.issues[0]?.message ?? "unknown"}`);
    }
    return parsed.data;
  }

  settings(): Settings {
    return this.read().settings;
  }

  listAccounts(): Account[] {
    return this.read().accounts.map(({ token: _token, ...account }) => account);
  }

  findAccount(alias: string): Account | undefined {
    return this.listAccounts().find((a) => a.alias === alias);
  }

  addAccount(input: NewAccount, token: StoredToken): Account {
    const account: Account = {
      ...input,
      id: randomUUID(),
      status: "active",
      createdAt: new Date().toISOString(),
    };
    this.update((data) => {
      if (data.accounts.some((a) => a.alias === account.alias)) {
        throw new UserFacingError(`Account alias '${account.alias}' already exists.`);
      }
      if (!data.oauthClients.some((c) => c.id === account.oauthClientId)) {
        throw new UserFacingError(`OAuth client '${account.oauthClientId}' is not configured.`);
      }
      data.accounts.push({ ...account, token: this.encryptToken(account.id, token) });
    });
    return account;
  }

  /** 説明・グループ・権限などを変更する。id / alias / email / createdAt は変えられない */
  updateAccount(
    alias: string,
    patch: Partial<Pick<Account, "description" | "groups" | "permissions" | "status" | "lastUsedAt">>,
  ): Account {
    let updated: Account | undefined;
    this.update((data) => {
      const record = data.accounts.find((a) => a.alias === alias);
      if (!record) throw new UserFacingError(`Unknown account '${alias}'.`);
      Object.assign(record, patch);
      if (patch.description === "") delete record.description;
      const { token: _token, ...account } = record;
      updated = account;
    });
    return updated!;
  }

  setAccountStatus(alias: string, status: AccountStatus): void {
    this.updateAccount(alias, { status });
  }

  /** 再認可: トークンを置き換えて status を active に戻す */
  replaceToken(alias: string, token: StoredToken): void {
    this.update((data) => {
      const record = data.accounts.find((a) => a.alias === alias);
      if (!record) throw new UserFacingError(`Unknown account '${alias}'.`);
      record.token = this.encryptToken(record.id, token);
      record.status = "active";
    });
  }

  updateSettings(patch: Partial<Settings>): Settings {
    let settings: Settings | undefined;
    this.update((data) => {
      Object.assign(data.settings, patch);
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) delete (data.settings as Record<string, unknown>)[k];
      }
      if (data.settings.defaultAccount && !data.accounts.some((a) => a.alias === data.settings.defaultAccount)) {
        throw new UserFacingError(`Unknown account '${data.settings.defaultAccount}'.`);
      }
      settings = data.settings;
    });
    return settings!;
  }

  removeAccount(alias: string): void {
    this.update((data) => {
      const before = data.accounts.length;
      data.accounts = data.accounts.filter((a) => a.alias !== alias);
      if (data.accounts.length === before) throw new UserFacingError(`Unknown account '${alias}'.`);
      if (data.settings.defaultAccount === alias) delete data.settings.defaultAccount;
    });
  }

  getToken(alias: string): StoredToken {
    const record = this.read().accounts.find((a) => a.alias === alias);
    if (!record) throw new UserFacingError(`Unknown account '${alias}'.`);
    const json = decrypt(this.getKey(), record.token, tokenAad(record.id));
    return StoredTokenSchema.parse(JSON.parse(json));
  }

  setToken(alias: string, token: StoredToken): void {
    this.update((data) => {
      const record = data.accounts.find((a) => a.alias === alias);
      if (!record) throw new UserFacingError(`Unknown account '${alias}'.`);
      record.token = this.encryptToken(record.id, token);
    });
  }

  setOAuthClient(id: string, clientId: string, clientSecret: string): void {
    this.update((data) => {
      const record = {
        id,
        clientId,
        clientSecret: encrypt(this.getKey(), clientSecret, clientSecretAad(id)),
        createdAt: new Date().toISOString(),
      };
      const i = data.oauthClients.findIndex((c) => c.id === id);
      if (i >= 0) data.oauthClients[i] = record;
      else data.oauthClients.push(record);
    });
  }

  getOAuthClient(id: string): { clientId: string; clientSecret: string } {
    const record = this.read().oauthClients.find((c) => c.id === id);
    if (!record) {
      throw new UserFacingError(`OAuth client '${id}' is not configured. Run \`${CLI_NAME} oauth setup\` first.`);
    }
    return { clientId: record.clientId, clientSecret: decrypt(this.getKey(), record.clientSecret, clientSecretAad(id)) };
  }

  /** 最新のファイル内容に対して変更を適用する。fn が例外を投げたら何も書かない */
  update(fn: (data: StoreFile) => void): void {
    const data = this.read();
    fn(data);
    this.writeAtomic(StoreFileSchema.parse(data));
  }

  private encryptToken(accountId: string, token: StoredToken) {
    return encrypt(this.getKey(), JSON.stringify(token), tokenAad(accountId));
  }

  private writeAtomic(data: StoreFile): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

const tokenAad = (accountId: string) => `account-token:${accountId}`;
const clientSecretAad = (oauthClientId: string) => `oauth-client-secret:${oauthClientId}`;
