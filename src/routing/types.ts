/** design.md 9章「結果の形式」 */
export type ErrorReason = "token_expired" | "revoked" | "timeout" | "api_error";

export type AccountError = {
  account: string;
  reason: ErrorReason;
  message: string;
};

export type WithAccount<T> = T & { account: string };

export type MultiAccountResult<T> = {
  results: Array<WithAccount<T>>;
  errors: AccountError[];
  truncated: boolean;
};
