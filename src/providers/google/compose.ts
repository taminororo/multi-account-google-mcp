import { randomBytes } from "node:crypto";
import { UserFacingError } from "../../errors.js";
import { htmlToText } from "./mime.js";

/** Claude 標準 Gmail コネクタの Attachment と同じ形 */
export type OutgoingAttachment = {
  /** base64 でエンコードした中身 */
  content: string;
  filename?: string | undefined;
  mimeType?: string | undefined;
  /** true なら HTML 本文中で `cid:attN`(N は attachments 全体での0始まりの位置)として参照する */
  inline?: boolean | undefined;
};

export type ComposeInput = {
  from?: string | undefined;
  to?: string[] | undefined;
  cc?: string[] | undefined;
  bcc?: string[] | undefined;
  subject?: string | undefined;
  body?: string | undefined;
  htmlBody?: string | undefined;
  attachments?: OutgoingAttachment[] | undefined;
  /** 返信時: 元メッセージの Message-ID */
  inReplyTo?: string | undefined;
  /** 返信時: 元メッセージの References + Message-ID */
  references?: string | undefined;
};

/** Gmail の上限(添付の合計 25MB) */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

const PLAIN_EMAIL = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]+$/;

/**
 * 利用者(Claude)が渡した宛先を検証する。標準コネクタと同じく「素のメールアドレス」だけを受け付ける。
 * 表示名つきの形式や改行を許すと、ヘッダーインジェクション(Bcc: を勝手に足す等)の入口になる。
 */
export function assertPlainEmails(list: string[] | undefined, field: string): string[] {
  const out: string[] = [];
  for (const raw of list ?? []) {
    const v = raw.trim();
    if (!PLAIN_EMAIL.test(v)) throw new UserFacingError(`Invalid email address in '${field}': ${JSON.stringify(raw)}`);
    out.push(v);
  }
  return out;
}

/** ヘッダー値から改行を除く(元メッセージから引き継ぐ値も含め、すべてのヘッダーに適用する) */
function sanitizeHeader(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

/**
 * RFC 2047 の encoded-word。ASCII だけならそのまま返す。
 * 1つの encoded-word が75文字以内になるよう、文字の途中で切らずに分割する。
 */
export function encodeHeaderWord(value: string): string {
  const clean = sanitizeHeader(value);
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  const words: string[] = [];
  let chunk = "";
  for (const ch of clean) {
    // base64 は 3バイト→4文字。"=?UTF-8?B?" + "?=" の12文字を引いて、1語あたり45バイトまで
    if (Buffer.byteLength(chunk + ch, "utf8") > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, "utf8").toString("base64")}?=`).join("\r\n ");
}

/** "Name <a@b>" 形式のアドレスの表示名部分だけをエンコードする */
function encodeAddress(addr: string): string {
  const clean = sanitizeHeader(addr);
  const m = /^(.*)<([^>]+)>$/.exec(clean);
  if (!m) return clean;
  const name = m[1]!.trim().replace(/^"|"$/g, "");
  return name ? `${encodeHeaderWord(name)} <${m[2]}>` : `<${m[2]}>`;
}

function wrapBase64(b64: string): string {
  return b64.replace(/.{1,76}/g, "$&\r\n").trimEnd();
}

function base64Part(contentType: string, data: Buffer, extraHeaders: string[] = []): string {
  return [`Content-Type: ${contentType}`, "Content-Transfer-Encoding: base64", ...extraHeaders, "", wrapBase64(data.toString("base64"))].join("\r\n");
}

function multipart(subtype: string, parts: string[]): string {
  const boundary = `=_${randomBytes(12).toString("hex")}`;
  return [`Content-Type: multipart/${subtype}; boundary="${boundary}"`, "", ...parts.map((p) => `--${boundary}\r\n${p}`), `--${boundary}--`].join("\r\n");
}

function filenameParams(filename: string): string {
  const clean = sanitizeHeader(filename).replace(/"/g, "'");
  if (/^[\x20-\x7e]*$/.test(clean)) return `filename="${clean}"`;
  // RFC 2231(新しいクライアント向け)と encoded-word(古いクライアント向け)の両方を付ける
  return `filename="${encodeHeaderWord(clean)}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}

/**
 * RFC 5322 のメッセージ(文字列)を組み立てる。
 *
 * 構造: multipart/mixed [ multipart/related [ multipart/alternative [text, html], inline... ], attachment... ]
 * 不要な層は省く(添付がなければ mixed なし、など)。
 */
export function buildMimeMessage(input: ComposeInput): string {
  const attachments = input.attachments ?? [];
  const decoded = attachments.map((a) => Buffer.from(a.content, "base64"));
  const total = decoded.reduce((n, b) => n + b.length, 0);
  if (total > MAX_ATTACHMENT_BYTES) {
    throw new UserFacingError("Attachments exceed 25MB in total. Upload large files to Drive and link them instead.");
  }

  const html = input.htmlBody;
  const text = input.body ?? (html !== undefined ? htmlToText(html) : "");
  const textPart = base64Part("text/plain; charset=UTF-8", Buffer.from(text, "utf8"));
  let bodyPart =
    html !== undefined
      ? multipart("alternative", [textPart, base64Part("text/html; charset=UTF-8", Buffer.from(html, "utf8"))])
      : textPart;

  const inlineParts: string[] = [];
  const fileParts: string[] = [];
  attachments.forEach((a, i) => {
    const mimeType = sanitizeHeader(a.mimeType ?? "application/octet-stream");
    const disposition = a.inline ? "inline" : "attachment";
    const headers = [`Content-Disposition: ${disposition}${a.filename ? `; ${filenameParams(a.filename)}` : ""}`];
    if (a.inline) headers.push(`Content-ID: <att${i}>`);
    const part = base64Part(mimeType, decoded[i]!, headers);
    (a.inline ? inlineParts : fileParts).push(part);
  });
  if (inlineParts.length) bodyPart = multipart("related", [bodyPart, ...inlineParts]);
  if (fileParts.length) bodyPart = multipart("mixed", [bodyPart, ...fileParts]);

  const headers: string[] = ["MIME-Version: 1.0"];
  if (input.from) headers.push(`From: ${encodeAddress(input.from)}`);
  if (input.to?.length) headers.push(`To: ${input.to.map(encodeAddress).join(", ")}`);
  if (input.cc?.length) headers.push(`Cc: ${input.cc.map(encodeAddress).join(", ")}`);
  if (input.bcc?.length) headers.push(`Bcc: ${input.bcc.map(encodeAddress).join(", ")}`);
  headers.push(`Subject: ${encodeHeaderWord(input.subject ?? "")}`);
  if (input.inReplyTo) headers.push(`In-Reply-To: ${sanitizeHeader(input.inReplyTo)}`);
  if (input.references) headers.push(`References: ${sanitizeHeader(input.references)}`);

  return `${headers.join("\r\n")}\r\n${bodyPart}\r\n`;
}

/** Gmail API の raw フィールド用(base64url) */
export function toRaw(message: string): string {
  return Buffer.from(message, "utf8").toString("base64url");
}

/** 件名の先頭に Re: / Fwd: を付ける(既に付いていれば付けない) */
export function prefixSubject(prefix: "Re" | "Fwd", subject: string | undefined): string {
  const s = (subject ?? "").trim();
  const re = prefix === "Re" ? /^re:/i : /^(fwd?|fw):/i;
  return re.test(s) ? s : `${prefix}: ${s}`;
}

/** "Name <a@b.c>" から "a@b.c" を取り出す(小文字化して比較用に使う) */
export function bareAddress(addr: string): string {
  const m = /<([^>]+)>/.exec(addr);
  return (m ? m[1]! : addr).trim().toLowerCase();
}

/** 引用(返信時の "> " 付きの元本文) */
export function quoteText(header: string, text: string): string {
  return `${header}\n${text
    .split(/\r?\n/)
    .map((l) => `> ${l}`)
    .join("\n")}`;
}
