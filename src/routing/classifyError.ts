import { CLI_NAME } from "../config/paths.js";
import type { AccountStatus } from "../store/schema.js";
import { redactSecrets } from "../util/redact.js";
import type { ErrorReason } from "./types.js";

export type ClassifiedError = {
  reason: ErrorReason;
  message: string;
  /**
   * 失敗の原因が確定的で、アカウントの status を変えるべきときだけ入れる。
   * 例: リフレッシュトークンが無効(invalid_grant)なら、再認可するまで何度呼んでも失敗する
   */
  accountStatus?: AccountStatus;
};

export type GoogleErrorInfo = {
  /** HTTP ステータス(401, 403, 429 など)。ネットワークエラー等では undefined */
  status?: number | undefined;
  /**
   * OAuth のトークンエンドポイントが返すエラーコード。
   * リフレッシュトークンが失効・取り消し済みだと "invalid_grant" になる
   */
  oauthError?: string | undefined;
  /** Gmail API などが返すエラーの理由。例: "insufficientPermissions", "rateLimitExceeded", "PERMISSION_DENIED" */
  apiReason?: string | undefined;
  /** 秘密情報を伏せ字にし、長さを切り詰めたメッセージ */
  message: string;
};

const MAX_MESSAGE_CHARS = 300;

/**
 * googleapis / gaxios のエラーから、分類に使う情報を取り出す。
 * gaxios のクラスに依存せず、形(プロパティ)だけを見る。
 */
export function inspectGoogleError(err: unknown): GoogleErrorInfo {
  const e = (err ?? {}) as {
    message?: unknown;
    status?: unknown;
    code?: unknown;
    response?: { status?: unknown; data?: unknown };
  };
  const status =
    typeof e.response?.status === "number" ? e.response.status : typeof e.status === "number" ? e.status : undefined;

  let oauthError: string | undefined;
  let apiReason: string | undefined;
  const data = e.response?.data as { error?: unknown } | undefined;
  if (typeof data?.error === "string") {
    // トークンエンドポイント: { error: "invalid_grant", error_description: "..." }
    oauthError = data.error;
  } else if (data?.error && typeof data.error === "object") {
    // Google API: { error: { code, message, status, errors: [{ reason }] } }
    const apiErr = data.error as { status?: unknown; errors?: Array<{ reason?: unknown }> };
    const first = apiErr.errors?.[0]?.reason;
    apiReason = typeof first === "string" ? first : typeof apiErr.status === "string" ? apiErr.status : undefined;
  }

  const rawMessage = typeof e.message === "string" ? e.message : String(err);
  return {
    status,
    oauthError,
    apiReason,
    message: redactSecrets(rawMessage).slice(0, MAX_MESSAGE_CHARS),
  };
}

const SCOPE_REASONS = new Set(["insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"]);
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "RESOURCE_EXHAUSTED", "quotaExceeded"]);
const API_DISABLED_REASONS = new Set(["accessNotConfigured", "SERVICE_DISABLED"]);

/**
 * 1アカウント分の失敗を、ツール結果の `errors[].reason` に分類する。
 * タイムアウトは fanOut 側で判定済みなので、ここには来ない。
 *
 * reason の種類は design.md 9章で決まっているので増やさず、利用者が取るべき行動の違いは message の先頭に書く。
 */
export function classifyError(err: unknown): ClassifiedError {
  const { status, oauthError, apiReason, message } = inspectGoogleError(err);

  // Google は「期限切れ」と「取り消し」を同じ invalid_grant で返し、区別できない。
  // どちらでも利用者がやることは再認可なので token_expired にまとめ、status を expired にして以後の呼び出しを止める
  if (oauthError === "invalid_grant") {
    return {
      reason: "token_expired",
      accountStatus: "expired",
      message: `Refresh token is expired or revoked. Re-authorize with \`${CLI_NAME} account reauth <alias>\`.`,
    };
  }
  if (oauthError === "invalid_client" || oauthError === "unauthorized_client") {
    return {
      reason: "api_error",
      message: `The OAuth client was rejected (deleted, or its secret changed). Run \`${CLI_NAME} oauth setup\`.`,
    };
  }
  // 401 はアクセストークンの問題。ライブラリが自動で更新するので一時的なことが多く、status は変えない
  if (status === 401) return { reason: "token_expired", message: `Access was rejected (401). ${message}` };
  if (apiReason && SCOPE_REASONS.has(apiReason)) {
    return {
      reason: "api_error",
      message: `Missing permission (OAuth scope). Run \`${CLI_NAME} account reauth <alias>\` and allow all requested access.`,
    };
  }
  if (status === 429 || (apiReason && RATE_LIMIT_REASONS.has(apiReason))) {
    return { reason: "api_error", message: `Rate limited by Google. Retry later. ${message}` };
  }
  if (apiReason && API_DISABLED_REASONS.has(apiReason)) {
    return { reason: "api_error", message: `This Google API is not enabled in your Google Cloud project. ${message}` };
  }

  return { reason: "api_error", message };
}
