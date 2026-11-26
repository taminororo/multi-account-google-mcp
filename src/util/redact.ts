/**
 * ログやエラーメッセージに紛れ込んだ Google の秘密情報を伏せ字にする。
 * 最後の防衛線であり、そもそも秘密情報をメッセージに入れないことが前提。
 */
const SECRET_PATTERNS: RegExp[] = [
  /ya29\.[0-9A-Za-z_\-]+/g, // アクセストークン
  /1\/\/[0-9A-Za-z_\-]+/g, // リフレッシュトークン
  /GOCSPX-[0-9A-Za-z_\-]+/g, // OAuth クライアントシークレット
  /eyJ[0-9A-Za-z_\-]+\.[0-9A-Za-z_\-]+\.[0-9A-Za-z_\-]+/g, // JWT(IDトークン)
];

export function redactSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((acc, re) => acc.replace(re, "[REDACTED]"), text);
}

/** stdio の MCP サーバーでは stdout がプロトコル専用なので、ログは必ず stderr に出す */
export const log = {
  info: (msg: string) => process.stderr.write(`[info] ${redactSecrets(msg)}\n`),
  warn: (msg: string) => process.stderr.write(`[warn] ${redactSecrets(msg)}\n`),
  error: (msg: string) => process.stderr.write(`[error] ${redactSecrets(msg)}\n`),
};
