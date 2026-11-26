const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);

/**
 * オーナーパスワードの入力画面。JavaScript は使わない(CSP で script を全面禁止できるように)。
 * 接続先(redirect のオリジン)を必ず表示する。見覚えのない接続先なら、オーナーはここで止められる。
 */
export function renderLoginPage(opts: {
  requestId: string;
  clientName: string;
  redirectOrigin: string;
  error?: string | undefined;
}): string {
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MCP サーバーへの接続の許可</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 28rem; margin: 3rem auto; padding: 0 1rem; color: #222; background: #fff; }
  .box { border: 1px solid #ccc; border-radius: 8px; padding: 1.25rem; }
  .err { color: #b00020; }
  code { background: #f3f3f3; padding: 0 .25rem; border-radius: 4px; }
  input[type=password] { width: 100%; padding: .5rem; font-size: 1rem; box-sizing: border-box; }
  button { margin-top: 1rem; padding: .5rem 1rem; font-size: 1rem; }
  @media (prefers-color-scheme: dark) { body { color: #eee; background: #111; } .box { border-color: #444; } code { background: #222; } }
</style>
</head>
<body>
<div class="box">
  <h1 style="font-size:1.2rem">接続の許可</h1>
  <p><strong>${escapeHtml(opts.clientName)}</strong> が、この MCP サーバー(Google アカウントへのアクセス)への接続を求めています。</p>
  <p>許可すると、認可結果は <code>${escapeHtml(opts.redirectOrigin)}</code> に送られます。心当たりがなければ、このページを閉じてください。</p>
  ${opts.error ? `<p class="err">${escapeHtml(opts.error)}</p>` : ""}
  <form method="post" action="/owner-login">
    <input type="hidden" name="request_id" value="${escapeHtml(opts.requestId)}">
    <label for="password">オーナーパスワード</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
    <button type="submit">許可する</button>
  </form>
</div>
</body>
</html>`;
}
