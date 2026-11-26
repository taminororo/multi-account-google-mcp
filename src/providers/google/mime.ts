import type { gmail_v1 } from "googleapis";

type Part = gmail_v1.Schema$MessagePart;

export function headerMap(part: Part | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const h of part?.headers ?? []) {
    if (h.name && h.value !== undefined && h.value !== null) map.set(h.name.toLowerCase(), h.value);
  }
  return map;
}

/**
 * アドレスのリストを分割する。表示名の中のカンマ("Doe, John" <j@example.com>)では分割しない。
 */
export function splitAddressList(value: string | undefined): string[] {
  if (!value) return [];
  const out: string[] = [];
  let current = "";
  let inQuotes = false;
  let angleDepth = 0;
  for (const ch of value) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && ch === "<") angleDepth++;
    else if (!inQuotes && ch === ">") angleDepth = Math.max(0, angleDepth - 1);
    if (ch === "," && !inQuotes && angleDepth === 0) {
      if (current.trim()) out.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/**
 * Gmail API の本文データ(base64url)を文字列にする。
 * 日本語メールは ISO-2022-JP や Shift_JIS のことがあるので、Content-Type の charset を見てデコードする。
 */
export function decodeBody(data: string, contentType: string | undefined): string {
  const bytes = Buffer.from(data, "base64url");
  const charset = /charset="?([^";\s]+)"?/i.exec(contentType ?? "")?.[1]?.toLowerCase() ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    // Node が知らない charset は UTF-8 として読む
    return new TextDecoder("utf-8").decode(bytes);
  }
}

export type Attachment = { attachmentId: string; filename: string; mimeType: string; size: number };

export type ExtractedContent = {
  plaintext?: string;
  html?: string;
  attachments: Attachment[];
};

/** MIME ツリーをたどって、最初の text/plain・最初の text/html・添付ファイルを集める */
export function extractContent(payload: Part | undefined): ExtractedContent {
  const result: ExtractedContent = { attachments: [] };
  const visit = (part: Part | undefined) => {
    if (!part) return;
    const mimeType = part.mimeType ?? "";
    const isAttachment = Boolean(part.filename) && Boolean(part.body?.attachmentId);
    if (isAttachment) {
      result.attachments.push({
        attachmentId: part.body!.attachmentId!,
        filename: part.filename!,
        mimeType,
        size: part.body?.size ?? 0,
      });
    } else if (part.body?.data) {
      const contentType = headerMap(part).get("content-type");
      if (mimeType === "text/plain" && result.plaintext === undefined) {
        result.plaintext = decodeBody(part.body.data, contentType);
      } else if (mimeType === "text/html" && result.html === undefined) {
        result.html = decodeBody(part.body.data, contentType);
      }
    }
    for (const child of part.parts ?? []) visit(child);
  };
  visit(payload);
  return result;
}

/**
 * HTML を読める程度のテキストにする簡易変換。
 * 正確な変換ではない(表やリストの構造は崩れる)。必要になったら専用ライブラリに置き換える。
 */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…[truncated ${text.length - maxChars} chars]`;
}
