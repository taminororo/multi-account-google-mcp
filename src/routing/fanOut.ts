import pLimit from "p-limit";
import type { Account } from "../store/schema.js";
import { classifyError, type ClassifiedError } from "./classifyError.js";
import type { AccountError } from "./types.js";

export class AccountTimeoutError extends Error {
  override name = "AccountTimeoutError";
}

export type FanOutOptions = {
  concurrency: number;
  timeoutMs: number;
  /** 分類済みの失敗を受け取る(アカウントの status 更新に使う)。ここで投げた例外は無視する */
  onAccountFailure?: (account: Account, classified: ClassifiedError) => void;
};

export type FanOutResult<T> = {
  ok: Array<{ account: string; value: T }>;
  errors: AccountError[];
};

/**
 * 複数アカウントに同じ処理を並列実行する(design.md 9章「読み取り系の横断実行」)。
 *
 * - 同時実行数を p-limit で制限する
 * - アカウントごとにタイムアウトし、AbortSignal で HTTP リクエストも中断する
 * - 1アカウントの失敗で全体を失敗させない。成功分は ok、失敗分は errors に入れる
 * - status が active でないアカウントは、API を呼ばずに errors に入れる
 * - 結果は入力のアカウント順に並ぶ(完了順ではない)
 */
export async function fanOut<T>(
  accounts: Account[],
  fn: (account: Account, signal: AbortSignal) => Promise<T>,
  opts: FanOutOptions,
): Promise<FanOutResult<T>> {
  const limit = pLimit(opts.concurrency);
  const settled = await Promise.all(
    accounts.map((account) =>
      limit(async (): Promise<{ account: string; value: T } | AccountError> => {
        if (account.status !== "active") {
          return {
            account: account.alias,
            reason: account.status === "revoked" ? "revoked" : "token_expired",
            message: `Account is ${account.status}. Re-authorize it with the CLI.`,
          };
        }
        try {
          return { account: account.alias, value: await withTimeout((signal) => fn(account, signal), opts.timeoutMs) };
        } catch (err) {
          if (err instanceof AccountTimeoutError) {
            return { account: account.alias, reason: "timeout", message: err.message };
          }
          const classified = classifyError(err);
          try {
            opts.onAccountFailure?.(account, classified);
          } catch {
            /* status の更新に失敗しても、ツール結果は返す */
          }
          return { account: account.alias, reason: classified.reason, message: classified.message };
        }
      }),
    ),
  );

  const result: FanOutResult<T> = { ok: [], errors: [] };
  for (const item of settled) {
    if ("value" in item) result.ok.push(item);
    else result.errors.push(item);
  }
  return result;
}

async function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new AccountTimeoutError(`Timed out after ${ms} ms.`);
      controller.abort(err);
      reject(err);
    }, ms);
  });
  try {
    return await Promise.race([fn(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
