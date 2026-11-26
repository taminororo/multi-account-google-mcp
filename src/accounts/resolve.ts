import { UserFacingError } from "../errors.js";
import type { Account, Service } from "../store/schema.js";

export const ALL = "all";
export const GROUP_PREFIX = "group:";

export type ResolveOptions = {
  /**
   * "read-multi":  読み取り系の横断対応ツール("all" / グループ / 省略可)
   * "read-single": 読み取り系だが対象が1アカウントに限られるツール(get_thread など。省略は既定アカウント)
   * "write":       書き込み系。単一エイリアスの明示のみ(CLAUDE.md「守ること」)
   */
  mode: "read-multi" | "read-single" | "write";
  defaultAccount?: string | undefined;
};

/**
 * `account` 引数(design.md 6章「アカウント指定のルール」)を、対象アカウントの配列に解決する。
 * 戻り値が空配列になることはない(該当なしはエラー)。
 */
export function resolveAccounts(spec: string | undefined, accounts: Account[], opts: ResolveOptions): Account[] {
  const known = () => (accounts.length ? accounts.map((a) => a.alias).join(", ") : "(none)");
  const trimmed = spec?.trim() || undefined;

  if (trimmed === undefined) {
    if (opts.mode === "write") {
      throw new UserFacingError(
        `'account' is required for write operations. Call list_accounts and pass one alias. Known: ${known()}`,
      );
    }
    if (!opts.defaultAccount) {
      throw new UserFacingError(`'account' is required (no default account is configured). Known: ${known()}`);
    }
    return [findByAlias(opts.defaultAccount, accounts, known)];
  }

  const isAll = trimmed === ALL;
  const isGroup = trimmed.startsWith(GROUP_PREFIX);
  if ((isAll || isGroup) && opts.mode !== "read-multi") {
    throw new UserFacingError(
      opts.mode === "write"
        ? `Write operations need a single account alias, not '${trimmed}'.`
        : `This tool works on one account at a time; '${trimmed}' is not allowed. Known: ${known()}`,
    );
  }

  if (isAll) {
    if (accounts.length === 0) throw new UserFacingError("No accounts are registered yet.");
    return accounts;
  }

  if (isGroup) {
    const group = trimmed.slice(GROUP_PREFIX.length);
    const members = accounts.filter((a) => a.groups.includes(group));
    if (members.length === 0) {
      const groups = [...new Set(accounts.flatMap((a) => a.groups))].sort();
      throw new UserFacingError(`No accounts in group '${group}'. Known groups: ${groups.join(", ") || "(none)"}`);
    }
    return members;
  }

  return [findByAlias(trimmed, accounts, known)];
}

function findByAlias(alias: string, accounts: Account[], known: () => string): Account {
  const found = accounts.find((a) => a.alias === alias);
  if (!found) throw new UserFacingError(`Unknown account '${alias}'. Known: ${known()}`);
  return found;
}

/** 書き込み系ツールで、アカウント単位の権限(design.md 10章)を強制する。トークンのスコープではなくサーバー側で止める */
export function assertWritable(account: Account, service: Service): void {
  if (account.permissions[service] !== "write") {
    throw new UserFacingError(
      `Account '${account.alias}' is read-only for ${service}. Change it with the CLI (account edit) if this is intended.`,
    );
  }
}
