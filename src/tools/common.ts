import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { calendar_v3, drive_v3, gmail_v1 } from "googleapis";
import { assertWritable, resolveAccounts } from "../accounts/resolve.js";
import { UserFacingError } from "../errors.js";
import { fanOut, type FanOutResult } from "../routing/fanOut.js";
import type { Account, AccountStatus, Service, Settings } from "../store/schema.js";
import { log, redactSecrets } from "../util/redact.js";

/** ツール層が必要とするものだけを並べる。テストではこれをモックに差し替える */
export type ToolDeps = {
  listAccounts(): Account[];
  settings(): Settings;
  gmailFor(account: Account): gmail_v1.Gmail;
  driveFor(account: Account): drive_v3.Drive;
  calendarFor(account: Account): calendar_v3.Calendar;
  /** リフレッシュトークンの失効が確定したときに呼ぶ。テストでは省略可 */
  markAccountStatus?(alias: string, status: AccountStatus): void;
};

// ---------- account 引数 ----------

export const readMultiAccountArg = z
  .string()
  .optional()
  .describe(
    'Which account(s) to use: an alias (e.g. "work"), "all" for every account, or "group:<name>" for a group. ' +
      "Call list_accounts first to see aliases and groups. If omitted, the default account is used (error if none is set).",
  );

export const readSingleAccountArg = z
  .string()
  .optional()
  .describe(
    'The alias of the account that owns the item (use the "account" field from search results). ' +
      '"all" and groups are not allowed. If omitted, the default account is used (error if none is set).',
  );

/** 書き込み系: 省略不可、"all" / グループ不可(CLAUDE.md「守ること」) */
export const writeAccountArg = z
  .string()
  .min(1)
  .describe(
    "Required. The single account alias to act as (call list_accounts first). " +
      '"all", groups and omission are not allowed for write operations.',
  );

// ---------- アカウントの解決と呼び出し ----------

export function resolveMulti(deps: ToolDeps, spec: string | undefined): Account[] {
  return resolveAccounts(spec, deps.listAccounts(), { mode: "read-multi", defaultAccount: deps.settings().defaultAccount });
}

export function resolveSingle(deps: ToolDeps, spec: string | undefined): Account {
  const [account] = resolveAccounts(spec, deps.listAccounts(), {
    mode: "read-single",
    defaultAccount: deps.settings().defaultAccount,
  });
  if (!account) throw new UserFacingError("No account resolved.");
  return account;
}

export function resolveWrite(deps: ToolDeps, spec: string | undefined, service: Service): Account {
  const [account] = resolveAccounts(spec, deps.listAccounts(), { mode: "write" });
  if (!account) throw new UserFacingError("No account resolved.");
  assertWritable(account, service);
  return account;
}

/** 複数アカウントに並列実行する。設定(同時実行数・タイムアウト)の適用と、失効したアカウントの status 更新をまとめる */
export function callAccounts<T>(
  deps: ToolDeps,
  accounts: Account[],
  fn: (account: Account, signal: AbortSignal) => Promise<T>,
): Promise<FanOutResult<T>> {
  const settings = deps.settings();
  return fanOut(accounts, fn, {
    concurrency: settings.concurrency,
    timeoutMs: settings.perAccountTimeoutMs,
    onAccountFailure: (account, classified) => {
      if (classified.accountStatus && classified.accountStatus !== account.status) {
        deps.markAccountStatus?.(account.alias, classified.accountStatus);
      }
    },
  });
}

/**
 * 1アカウントだけを呼ぶ。横断実行と同じタイムアウト・エラー分類を通し、失敗は UserFacingError にする。
 */
export async function callOne<T>(
  deps: ToolDeps,
  account: Account,
  fn: (account: Account, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const { ok, errors } = await callAccounts(deps, [account], fn);
  const first = ok[0];
  if (first) return first.value;
  const e = errors[0];
  throw new UserFacingError(`[${account.alias}] ${e?.reason ?? "api_error"}: ${e?.message ?? "unknown error"}`);
}

// ---------- 結果 ----------

export function jsonResult(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

/** ハンドラーが JSON 以外(ファイルの中身など)を返したいときに使う目印 */
const RAW = Symbol("rawToolResult");
export type RawToolResult = { [RAW]: true; result: CallToolResult };
export function rawResult(result: CallToolResult): RawToolResult {
  return { [RAW]: true, result };
}
function isRaw(v: unknown): v is RawToolResult {
  return typeof v === "object" && v !== null && RAW in v;
}

/**
 * ツールの処理を包み、例外を MCP のエラー結果に変える。
 * UserFacingError のメッセージはそのまま返す。それ以外は詳細を stderr にだけ出し、利用者には一般的な文言を返す
 * (想定外の例外のメッセージに秘密情報が含まれていないとは保証できないため)。
 */
export async function runTool(name: string, fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    const value = await fn();
    return isRaw(value) ? value.result : jsonResult(value);
  } catch (err) {
    if (err instanceof UserFacingError) {
      return { isError: true, content: [{ type: "text", text: err.message }] };
    }
    log.error(`${name} failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Internal error in ${name}: ${redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200)}`,
        },
      ],
    };
  }
}
