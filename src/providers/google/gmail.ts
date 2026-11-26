import type { gmail_v1 } from "googleapis";
import pLimit from "p-limit";
import { UserFacingError } from "../../errors.js";
import { extractContent, headerMap, htmlToText, splitAddressList, truncateText, type Attachment } from "./mime.js";

/** Claude 標準 Gmail コネクタの search_threads と同じ値(design.md 9章: 名前と引数を揃える) */
export const THREAD_VIEWS = [
  "THREAD_VIEW_UNSPECIFIED",
  "THREAD_VIEW_METADATA_ONLY",
  "THREAD_VIEW_MINIMAL",
  "THREAD_VIEW_IDS_ONLY",
  "THREAD_VIEW_SUMMARY",
] as const;
export type ThreadView = (typeof THREAD_VIEWS)[number];

/** Claude 標準 Gmail コネクタの get_thread と同じ値 */
export const MESSAGE_FORMATS = ["MESSAGE_FORMAT_UNSPECIFIED", "MINIMAL", "FULL_CONTENT", "METADATA_ONLY", "PLAIN_TEXT"] as const;
export type MessageFormat = (typeof MESSAGE_FORMATS)[number];

/** search_threads が1スレッドあたりに返すメッセージ数(標準コネクタに合わせて5) */
const MESSAGES_PER_THREAD = 5;
/** threads.get を並列に呼ぶ数(1アカウントあたり)。Gmail のユーザー単位クォータを食いつぶさないため小さめ */
const THREAD_FETCH_CONCURRENCY = 5;
/** 本文1通あたりの上限文字数。Claude のコンテキストを圧迫しないため */
const MAX_BODY_CHARS = 50_000;

const METADATA_HEADERS = ["From", "To", "Cc", "Bcc", "Subject", "Date"];

export type MessageSummary = {
  id: string;
  threadId: string;
  sender?: string;
  toRecipients: string[];
  ccRecipients: string[];
  bccRecipients: string[];
  date?: string;
  labelIds: string[];
  subject?: string;
  snippet?: string;
  viewUrl: string;
};

export type MessageDetail = MessageSummary & {
  plaintextBody?: string;
  htmlBody?: string;
  attachmentIds?: string[];
  attachments?: Attachment[];
};

export type ThreadSummary = {
  id: string;
  messageCount?: number;
  viewUrl: string;
  /** スレッド内で最も新しいメッセージの日時(ISO 8601)。複数アカウントの結果を並べる基準 */
  latestDate?: string;
  messages?: MessageSummary[];
};

export type SearchThreadsParams = {
  query?: string | undefined;
  pageSize: number;
  pageToken?: string | undefined;
  includeTrash?: boolean | undefined;
  view?: ThreadView | undefined;
};

export type SearchThreadsPage = { threads: ThreadSummary[]; nextPageToken?: string };

export type ThreadDetail = { id: string; viewUrl: string; messages: MessageDetail[] };

/**
 * Gmail の URL。authuser にメールアドレスを入れて、ブラウザで別アカウントが開かないようにする
 * (複数アカウントでは、/mail/u/0/ のような番号はブラウザのログイン順に依存して当てにならない)
 */
export function gmailViewUrl(email: string, id: string): string {
  return `https://mail.google.com/mail/?authuser=${encodeURIComponent(email)}#all/${id}`;
}

export async function searchThreads(
  gmail: gmail_v1.Gmail,
  email: string,
  params: SearchThreadsParams,
  signal?: AbortSignal,
): Promise<SearchThreadsPage> {
  const view = params.view ?? "THREAD_VIEW_MINIMAL";
  let q = params.query;
  // includeSpamTrash はスパムも含めてしまうので、ゴミ箱だけを含めたいときはスパムを除外する
  if (params.includeTrash) q = q ? `(${q}) -in:spam` : "-in:spam";

  const list = await gmail.users.threads.list(
    { userId: "me", q, maxResults: params.pageSize, pageToken: params.pageToken, includeSpamTrash: params.includeTrash ?? false },
    { signal },
  );
  const nextPageToken = list.data.nextPageToken ?? undefined;
  const ids = (list.data.threads ?? []).map((t) => t.id).filter((id): id is string => Boolean(id));

  if (view === "THREAD_VIEW_IDS_ONLY") {
    return { threads: ids.map((id) => ({ id, viewUrl: gmailViewUrl(email, id) })), ...(nextPageToken && { nextPageToken }) };
  }

  const limit = pLimit(THREAD_FETCH_CONCURRENCY);
  const includeSubject = view !== "THREAD_VIEW_METADATA_ONLY";
  const threads = await Promise.all(
    ids.map((id) =>
      limit(async (): Promise<ThreadSummary> => {
        const res = await gmail.users.threads.get(
          { userId: "me", id, format: "metadata", metadataHeaders: METADATA_HEADERS },
          { signal },
        );
        const all = (res.data.messages ?? []).filter((m) => !m.labelIds?.includes("DRAFT"));
        const take = view === "THREAD_VIEW_SUMMARY" ? 1 : MESSAGES_PER_THREAD;
        // 新しいメッセージから take 件
        const picked = all.slice(-take).map((m) => toSummary(m, email, includeSubject));
        const latest = picked.at(-1)?.date;
        return {
          id,
          viewUrl: gmailViewUrl(email, id),
          messageCount: all.length,
          ...(latest && { latestDate: latest }),
          messages: picked,
        };
      }),
    ),
  );
  return { threads, ...(nextPageToken && { nextPageToken }) };
}

export async function getThread(
  gmail: gmail_v1.Gmail,
  email: string,
  threadId: string,
  messageFormat: MessageFormat = "PLAIN_TEXT",
  signal?: AbortSignal,
): Promise<ThreadDetail> {
  const metadataOnly = messageFormat === "METADATA_ONLY" || messageFormat === "MINIMAL";
  const res = await gmail.users.threads.get(
    metadataOnly
      ? { userId: "me", id: threadId, format: "metadata", metadataHeaders: METADATA_HEADERS }
      : { userId: "me", id: threadId, format: "full" },
    { signal },
  );

  const messages = (res.data.messages ?? [])
    .filter((m) => !m.labelIds?.includes("DRAFT")) // 標準コネクタと同じく下書きは除く
    .map((m) => toDetail(m, email, messageFormat));

  return { id: res.data.id ?? threadId, viewUrl: gmailViewUrl(email, res.data.id ?? threadId), messages };
}

export async function getMessage(
  gmail: gmail_v1.Gmail,
  email: string,
  messageId: string,
  messageFormat: MessageFormat = "PLAIN_TEXT",
  signal?: AbortSignal,
): Promise<MessageDetail> {
  const metadataOnly = messageFormat === "METADATA_ONLY" || messageFormat === "MINIMAL";
  const res = await gmail.users.messages.get(
    metadataOnly
      ? { userId: "me", id: messageId, format: "metadata", metadataHeaders: METADATA_HEADERS }
      : { userId: "me", id: messageId, format: "full" },
    { signal },
  );
  if (res.data.labelIds?.includes("DRAFT")) {
    throw new UserFacingError("This message is a draft. Use gmail_list_drafts to read drafts.");
  }
  return toDetail(res.data, email, messageFormat);
}

/** format=full / metadata で取ったメッセージを、messageFormat に応じた形にする */
export function toDetail(m: gmail_v1.Schema$Message, email: string, messageFormat: MessageFormat): MessageDetail {
  const metadataOnly = messageFormat === "METADATA_ONLY" || messageFormat === "MINIMAL";
  const summary = toSummary(m, email, messageFormat !== "METADATA_ONLY");
  if (metadataOnly) return summary;

  const { plaintext, html, attachments } = extractContent(m.payload);
  const plain = plaintext ?? (html ? htmlToText(html) : undefined);
  return {
    ...summary,
    ...(plain !== undefined && { plaintextBody: truncateText(plain, MAX_BODY_CHARS) }),
    ...(messageFormat === "FULL_CONTENT" && html !== undefined && { htmlBody: truncateText(html, MAX_BODY_CHARS) }),
    attachmentIds: attachments.map((a) => a.attachmentId),
    attachments,
  };
}

// ---------- 下書き・ラベル・添付(読み取り) ----------

export const DRAFT_VIEWS = ["DRAFT_VIEW_UNSPECIFIED", "DRAFT_VIEW_METADATA_ONLY", "DRAFT_VIEW_FULL"] as const;
export type DraftView = (typeof DRAFT_VIEWS)[number];

export type DraftSummary = {
  id: string;
  threadId?: string;
  messageId?: string;
  toRecipients: string[];
  ccRecipients: string[];
  bccRecipients: string[];
  date?: string;
  subject?: string;
  plaintextBody?: string;
  viewUrl: string;
};

export async function listDrafts(
  gmail: gmail_v1.Gmail,
  email: string,
  params: { query?: string | undefined; pageSize: number; pageToken?: string | undefined; view?: DraftView | undefined },
  signal?: AbortSignal,
): Promise<{ drafts: DraftSummary[]; nextPageToken?: string }> {
  const list = await gmail.users.drafts.list(
    { userId: "me", q: params.query, maxResults: params.pageSize, pageToken: params.pageToken },
    { signal },
  );
  const full = params.view === "DRAFT_VIEW_FULL";
  const limit = pLimit(THREAD_FETCH_CONCURRENCY);
  const drafts = await Promise.all(
    (list.data.drafts ?? [])
      .map((d) => d.id)
      .filter((id): id is string => Boolean(id))
      .map((id) =>
        limit(async (): Promise<DraftSummary> => {
          const res = await gmail.users.drafts.get(
            { userId: "me", id, format: full ? "full" : "metadata" },
            { signal },
          );
          const m = res.data.message ?? {};
          const h = headerMap(m.payload);
          const date = m.internalDate ? new Date(Number(m.internalDate)).toISOString() : undefined;
          const subject = h.get("subject");
          let plaintextBody: string | undefined;
          if (full) {
            const { plaintext, html } = extractContent(m.payload);
            const plain = plaintext ?? (html ? htmlToText(html) : undefined);
            if (plain !== undefined) plaintextBody = truncateText(plain, MAX_BODY_CHARS);
          }
          return {
            id,
            ...(m.threadId && { threadId: m.threadId }),
            ...(m.id && { messageId: m.id }),
            toRecipients: splitAddressList(h.get("to")),
            ccRecipients: splitAddressList(h.get("cc")),
            bccRecipients: splitAddressList(h.get("bcc")),
            ...(date && { date }),
            ...(full && subject !== undefined && { subject }),
            ...(plaintextBody !== undefined && { plaintextBody }),
            viewUrl: `https://mail.google.com/mail/?authuser=${encodeURIComponent(email)}#drafts/${m.id ?? id}`,
          };
        }),
      ),
  );
  const nextPageToken = list.data.nextPageToken ?? undefined;
  return { drafts, ...(nextPageToken && { nextPageToken }) };
}

export type LabelInfo = {
  id: string;
  name: string;
  type?: string;
  messagesTotal?: number;
  messagesUnread?: number;
};

export async function listLabels(gmail: gmail_v1.Gmail, signal?: AbortSignal): Promise<LabelInfo[]> {
  const res = await gmail.users.labels.list({ userId: "me" }, { signal });
  return (res.data.labels ?? [])
    .filter((l): l is gmail_v1.Schema$Label & { id: string; name: string } => Boolean(l.id && l.name))
    .map((l) => ({
      id: l.id,
      name: l.name,
      ...(l.type && { type: l.type }),
      ...(typeof l.messagesTotal === "number" && { messagesTotal: l.messagesTotal }),
      ...(typeof l.messagesUnread === "number" && { messagesUnread: l.messagesUnread }),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** 添付ファイルの中身。サイズの上限は呼び出し側で判断する */
export async function getAttachment(
  gmail: gmail_v1.Gmail,
  messageId: string,
  attachmentId: string,
  signal?: AbortSignal,
): Promise<{ data: Buffer; attachment?: Attachment }> {
  const [att, msg] = await Promise.all([
    gmail.users.messages.attachments.get({ userId: "me", messageId, id: attachmentId }, { signal }),
    gmail.users.messages.get({ userId: "me", id: messageId, format: "full" }, { signal }),
  ]);
  if (!att.data.data) throw new UserFacingError("Attachment has no data.");
  const meta = extractContent(msg.data.payload).attachments.find((a) => a.attachmentId === attachmentId);
  return { data: Buffer.from(att.data.data, "base64url"), ...(meta && { attachment: meta }) };
}

function toSummary(m: gmail_v1.Schema$Message, email: string, includeSubject: boolean): MessageSummary {
  const h = headerMap(m.payload);
  const id = m.id ?? "";
  const date = m.internalDate ? new Date(Number(m.internalDate)).toISOString() : undefined;
  const sender = h.get("from");
  const subject = h.get("subject");
  return {
    id,
    threadId: m.threadId ?? "",
    ...(sender !== undefined && { sender }),
    toRecipients: splitAddressList(h.get("to")),
    ccRecipients: splitAddressList(h.get("cc")),
    bccRecipients: splitAddressList(h.get("bcc")),
    ...(date !== undefined && { date }),
    labelIds: m.labelIds ?? [],
    ...(includeSubject && subject !== undefined && { subject }),
    ...(includeSubject && m.snippet && { snippet: m.snippet }),
    viewUrl: gmailViewUrl(email, id),
  };
}
