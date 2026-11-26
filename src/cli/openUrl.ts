import { spawn } from "node:child_process";

/**
 * 既定のブラウザで URL を開く。開けなくても困らないよう、URL は必ず画面にも出す
 * (SSH 先などブラウザがない環境では、表示された URL を手元のブラウザに貼ってもらう)。
 */
export function openUrl(url: string): void {
  process.stderr.write(`\nOpen this URL in your browser to sign in:\n\n  ${url}\n\n`);
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args as string[], { stdio: "ignore", detached: true });
    child.on("error", () => {
      /* ブラウザを開けなくても、URL は表示済み */
    });
    child.unref();
  } catch {
    /* 同上 */
  }
}
