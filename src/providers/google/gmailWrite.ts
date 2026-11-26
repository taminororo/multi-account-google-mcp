import type { gmail_v1 } from "googleapis";
import { UserFacingError } from "../../errors.js";
import {
  bareAddress,
  buildMimeMessage,
  prefixSubject,
  quoteText,
  toRaw,
  type ComposeInput,
  type OutgoingAttachment,
} from "./compose.js";
import { gmailViewUrl } from "./gmail.js";
import { extractContent, headerMap, htmlToText, splitAddressList } from "./mime.js";

type Gmail = gmail_v1.Gmail;
type Opts = { signal?: AbortSignal | undefined };

export type ComposeFields = {
  to?: string[] | undefined;
  cc?: string[] | undefined;
  bcc?: string[] | undefined;
  subject?: string | undefined;
  body?: string | undefined;
  htmlBody?: string | undefined;
  attachments?: OutgoingAttachment[] | undefined;
  includeSignature?: boolean | undefined;
};

export type SentRef = { id: string; threadId?: string; viewUrl: string; labelIds?: string[] };
export type DraftRef = { id: string; messageId?: string; threadId?: string; viewUrl: string };

// ---------- 署名 ----------

/** 既定の送信元(sendAs)に設定された Gmail の署名(HTML)。無ければ undefined */
export async function getSignature(gmail: Gmail, { signal }: Opts = {}): Promise<string | undefined> {
  const res = await gmail.users.settings.sendAs.list({ userId: "me" }, { signal });
  const primary = res.data.sendAs?.find((s) => s.isDefault) ?? res.data.sendAs?.find((s) => s.isPrimary);
  return primary?.signature || undefined;
}

/** 本文の末尾に署名を付ける。HTML 本文があれば HTML に、テキストにはテキスト化した署名を付ける */
function appendSignature(fields: ComposeFields, signatureHtml: string | undefined): ComposeFields {
  if (!signatureHtml) return fields;
  const sigText = htmlToText(signatureHtml);
  return {
    ...fields,
    ...(fields.body !== undefined || fields.htmlBody === undefined ? { body: `${fields.body ?? ""}\n\n-- \n${sigText}` } : {}),
    ...(fields.htmlBody !== undefined && { htmlBody: `${fields.htmlBody}<br><br><div class="gmail_signature">${signatureHtml}</div>` }),
  };
}

async function withSignature(gmail: Gmail, fields: ComposeFields, opts: Opts): Promise<ComposeFields> {
  return fields.includeSignature ? appendSignature(fields, await getSignature(gmail, opts)) : fields;
}

// ---------- 返信元の情報 ----------

type Original = {
  id: string;
  threadId: string;
  from?: string;
  replyTo?: string;
  to: string[];
  cc: string[];
  subject?: string;
  date?: string;
  messageIdHeader?: string;
  references?: string;
  plaintext: string;
  html?: string;
  attachments: Array<{ attachmentId: string; filename: string; mimeType: string; size: number }>;
};

async function fetchOriginal(gmail: Gmail, messageId: string, { signal }: Opts): Promise<Original> {
  const res = await gmail.users.messages.get({ userId: "me", id: messageId, format: "full" }, { signal });
  const m = res.data;
  if (!m.id || !m.threadId) throw new UserFacingError(`Message ${messageId} not found.`);
  const h = headerMap(m.payload);
  const { plaintext, html, attachments } = extractContent(m.payload);
  const from = h.get("from");
  const replyTo = h.get("reply-to");
  const subject = h.get("subject");
  const date = h.get("date");
  const messageIdHeader = h.get("message-id");
  const references = h.get("references");
  return {
    id: m.id,
    threadId: m.threadId,
    ...(from !== undefined && { from }),
    ...(replyTo !== undefined && { replyTo }),
    to: splitAddressList(h.get("to")),
    cc: splitAddressList(h.get("cc")),
    ...(subject !== undefined && { subject }),
    ...(date !== undefined && { date }),
    ...(messageIdHeader !== undefined && { messageIdHeader }),
    ...(references !== undefined && { references }),
    plaintext: plaintext ?? (html ? htmlToText(html) : ""),
    ...(html !== undefined && { html }),
    attachments,
  };
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** 返信の本文に元メッセージの引用を付ける(Gmail のウェブ版と同様の形) */
function withQuote(fields: ComposeFields, original: Original): ComposeFields {
  const header = `On ${original.date ?? "an earlier date"}, ${original.from ?? "the sender"} wrote:`;
  const body = fields.body ?? (fields.htmlBody !== undefined ? htmlToText(fields.htmlBody) : "");
  return {
    ...fields,
    body: `${body}\n\n${quoteText(header, original.plaintext)}`,
    ...(fields.htmlBody !== undefined && {
      htmlBody: `${fields.htmlBody}<br><div class="gmail_quote"><div>${escapeHtml(header)}</div><blockquote style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">${
        original.html ?? escapeHtml(original.plaintext).replace(/\n/g, "<br>")
      }</blockquote></div>`,
    }),
  };
}

function replyHeaders(original: Original): Pick<ComposeInput, "inReplyTo" | "references"> {
  if (!original.messageIdHeader) return {};
  return {
    inReplyTo: original.messageIdHeader,
    references: [original.references, original.messageIdHeader].filter(Boolean).join(" "),
  };
}

/**
 * 返信の宛先を決める。to / cc が指定されていればそれを優先する。
 * replyAll では元の To / Cc も含め、自分自身と重複は除く。
 */
export function replyRecipients(
  original: Pick<Original, "from" | "replyTo" | "to" | "cc">,
  selfEmail: string,
  replyAll: boolean,
): { to: string[]; cc: string[] } {
  const self = selfEmail.toLowerCase();
  const fromSelf = original.from !== undefined && bareAddress(original.from) === self;
  // 自分が送ったメッセージへの返信は、元の宛先に送る(Gmail のウェブ版と同じ挙動)
  const primary = fromSelf ? original.to : [original.replyTo ?? original.from ?? ""].filter(Boolean);
  const seen = new Set<string>([self]);
  const dedupe = (list: string[]) =>
    list.filter((a) => {
      const k = bareAddress(a);
      if (!k || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  const to = dedupe(primary);
  const cc = replyAll ? dedupe([...(fromSelf ? [] : original.to), ...original.cc]) : [];
  return { to, cc };
}

// ---------- 下書き ----------

export async function createDraft(
  gmail: Gmail,
  email: string,
  fields: ComposeFields & { replyToMessageId?: string | undefined },
  opts: Opts = {},
): Promise<DraftRef> {
  let compose: ComposeInput = await withSignature(gmail, fields, opts);
  let threadId: string | undefined;
  if (fields.replyToMessageId) {
    const original = await fetchOriginal(gmail, fields.replyToMessageId, opts);
    threadId = original.threadId;
    const recipients = replyRecipients(original, email, false);
    compose = {
      ...withQuote(compose, original),
      to: fields.to?.length ? fields.to : recipients.to,
      subject: fields.subject ?? prefixSubject("Re", original.subject),
      ...replyHeaders(original),
    };
  }
  const res = await gmail.users.drafts.create(
    { userId: "me", requestBody: { message: { raw: toRaw(buildMimeMessage(compose)), ...(threadId && { threadId }) } } },
    { signal: opts.signal },
  );
  return draftRef(res.data, email);
}

/**
 * 下書きを更新する(標準コネクタと同じマージ規則)。
 * 指定した項目だけ上書きし、省略した項目は既存の値を残す。添付は引き継がない(指定しなければ消える)。
 */
export async function updateDraft(
  gmail: Gmail,
  email: string,
  draftId: string,
  fields: ComposeFields,
  opts: Opts = {},
): Promise<DraftRef> {
  const existing = await gmail.users.drafts.get({ userId: "me", id: draftId, format: "full" }, { signal: opts.signal });
  const m = existing.data.message ?? {};
  const h = headerMap(m.payload);
  const { plaintext, html } = extractContent(m.payload);
  const nonEmpty = (list: string[] | undefined) => (list && list.length ? list : undefined);

  const bodyGiven = Boolean(fields.body) || Boolean(fields.htmlBody);
  const compose: ComposeInput = {
    to: nonEmpty(fields.to) ?? splitAddressList(h.get("to")),
    cc: nonEmpty(fields.cc) ?? splitAddressList(h.get("cc")),
    bcc: nonEmpty(fields.bcc) ?? splitAddressList(h.get("bcc")),
    subject: fields.subject || h.get("subject"),
    // 本文: どちらかが指定されたら、指定されなかった方は消す(標準コネクタと同じ)
    ...(bodyGiven
      ? { body: fields.body || undefined, htmlBody: fields.htmlBody || undefined }
      : { body: plaintext, htmlBody: html }),
    attachments: fields.attachments,
    inReplyTo: h.get("in-reply-to"),
    references: h.get("references"),
  };
  const res = await gmail.users.drafts.update(
    {
      userId: "me",
      id: draftId,
      requestBody: { id: draftId, message: { raw: toRaw(buildMimeMessage(compose)), ...(m.threadId && { threadId: m.threadId }) } },
    },
    { signal: opts.signal },
  );
  return draftRef(res.data, email);
}

function draftRef(d: gmail_v1.Schema$Draft, email: string): DraftRef {
  const id = d.id ?? "";
  return {
    id,
    ...(d.message?.id && { messageId: d.message.id }),
    ...(d.message?.threadId && { threadId: d.message.threadId }),
    viewUrl: `https://mail.google.com/mail/?authuser=${encodeURIComponent(email)}#drafts/${d.message?.id ?? id}`,
  };
}

// ---------- 送信 ----------

export async function sendMessage(
  gmail: Gmail,
  email: string,
  fields: ComposeFields & {
    draftId?: string | undefined;
    replyThreadId?: string | undefined;
    replyToMessageId?: string | undefined;
  },
  opts: Opts = {},
): Promise<SentRef> {
  if (fields.draftId) {
    const res = await gmail.users.drafts.send({ userId: "me", requestBody: { id: fields.draftId } }, { signal: opts.signal });
    return sentRef(res.data, email);
  }
  if (!fields.to?.length && !fields.cc?.length && !fields.bcc?.length) {
    throw new UserFacingError("At least one recipient (to, cc or bcc) is required, or pass draftId.");
  }
  let compose: ComposeInput = await withSignature(gmail, fields, opts);
  let threadId = fields.replyThreadId;
  if (fields.replyToMessageId) {
    const original = await fetchOriginal(gmail, fields.replyToMessageId, opts);
    threadId = original.threadId;
    compose = { ...compose, subject: fields.subject ?? prefixSubject("Re", original.subject), ...replyHeaders(original) };
  }
  const res = await gmail.users.messages.send(
    { userId: "me", requestBody: { raw: toRaw(buildMimeMessage(compose)), ...(threadId && { threadId }) } },
    { signal: opts.signal },
  );
  return sentRef(res.data, email);
}

/**
 * 返信する。返信は元メッセージを読めたアカウント(= 指定したアカウント)から送られるので、
 * 「元スレッドのアカウントに固定」(design.md 9章)は自然に満たされる。
 */
export async function reply(
  gmail: Gmail,
  email: string,
  fields: ComposeFields & { messageId: string; replyAll?: boolean | undefined },
  opts: Opts = {},
): Promise<SentRef> {
  if (!fields.body && !fields.htmlBody) throw new UserFacingError("Either body or htmlBody is required.");
  const original = await fetchOriginal(gmail, fields.messageId, opts);
  const recipients = replyRecipients(original, email, fields.replyAll ?? false);
  const to = fields.to?.length ? fields.to : recipients.to;
  if (!to.length) throw new UserFacingError("Could not determine whom to reply to. Pass 'to' explicitly.");
  const signed = await withSignature(gmail, fields, opts);
  const compose: ComposeInput = {
    ...withQuote(signed, original),
    to,
    cc: fields.cc?.length ? fields.cc : recipients.cc,
    bcc: fields.bcc,
    subject: prefixSubject("Re", original.subject),
    ...replyHeaders(original),
  };
  const res = await gmail.users.messages.send(
    { userId: "me", requestBody: { raw: toRaw(buildMimeMessage(compose)), threadId: original.threadId } },
    { signal: opts.signal },
  );
  return sentRef(res.data, email);
}

/** 転送する。元の添付ファイルも付け直す(標準コネクタと同じ) */
export async function forward(
  gmail: Gmail,
  email: string,
  fields: {
    messageId: string;
    to?: string[] | undefined;
    cc?: string[] | undefined;
    bcc?: string[] | undefined;
    forwardText?: string | undefined;
    htmlBody?: string | undefined;
    attachments?: OutgoingAttachment[] | undefined;
    includeSignature?: boolean | undefined;
  },
  opts: Opts = {},
): Promise<SentRef & { originalMessageId: string }> {
  if (!fields.to?.length && !fields.cc?.length && !fields.bcc?.length) {
    throw new UserFacingError("At least one recipient (to, cc or bcc) is required.");
  }
  const original = await fetchOriginal(gmail, fields.messageId, opts);

  const originalAttachments: OutgoingAttachment[] = [];
  for (const a of original.attachments) {
    const res = await gmail.users.messages.attachments.get(
      { userId: "me", messageId: original.id, id: a.attachmentId },
      { signal: opts.signal },
    );
    if (res.data.data) {
      originalAttachments.push({
        content: Buffer.from(res.data.data, "base64url").toString("base64"),
        filename: a.filename,
        mimeType: a.mimeType,
      });
    }
  }

  const headerLines = [
    "---------- Forwarded message ---------",
    `From: ${original.from ?? ""}`,
    `Date: ${original.date ?? ""}`,
    `Subject: ${original.subject ?? ""}`,
    `To: ${original.to.join(", ")}`,
    ...(original.cc.length ? [`Cc: ${original.cc.join(", ")}`] : []),
  ];
  const signed = await withSignature(gmail, { body: fields.forwardText, htmlBody: fields.htmlBody, includeSignature: fields.includeSignature }, opts);
  const intro = signed.body ?? (signed.htmlBody !== undefined ? htmlToText(signed.htmlBody) : "");
  const compose: ComposeInput = {
    to: fields.to,
    cc: fields.cc,
    bcc: fields.bcc,
    subject: prefixSubject("Fwd", original.subject),
    body: `${intro}\n\n${headerLines.join("\n")}\n\n${original.plaintext}`,
    ...((signed.htmlBody !== undefined || original.html !== undefined) && {
      htmlBody: `${signed.htmlBody ?? escapeHtml(intro).replace(/\n/g, "<br>")}<br><br><div class="gmail_quote">${headerLines
        .map(escapeHtml)
        .join("<br>")}<br><br>${original.html ?? escapeHtml(original.plaintext).replace(/\n/g, "<br>")}</div>`,
    }),
    attachments: [...originalAttachments, ...(fields.attachments ?? [])],
  };
  const res = await gmail.users.messages.send(
    { userId: "me", requestBody: { raw: toRaw(buildMimeMessage(compose)), threadId: original.threadId } },
    { signal: opts.signal },
  );
  return { ...sentRef(res.data, email), originalMessageId: original.id };
}

function sentRef(m: gmail_v1.Schema$Message, email: string): SentRef {
  const id = m.id ?? "";
  return {
    id,
    ...(m.threadId && { threadId: m.threadId }),
    viewUrl: gmailViewUrl(email, id),
    ...(m.labelIds && { labelIds: m.labelIds }),
  };
}

// ---------- ラベル・ゴミ箱・迷惑メール ----------

export async function modifyThreadLabels(
  gmail: Gmail,
  threadId: string,
  change: { add?: string[]; remove?: string[] },
  opts: Opts = {},
): Promise<{ id: string; labelIds: string[] }> {
  const res = await gmail.users.threads.modify(
    { userId: "me", id: threadId, requestBody: { addLabelIds: change.add ?? [], removeLabelIds: change.remove ?? [] } },
    { signal: opts.signal },
  );
  const labelIds = [...new Set((res.data.messages ?? []).flatMap((m) => m.labelIds ?? []))];
  return { id: res.data.id ?? threadId, labelIds };
}

export async function trashThread(gmail: Gmail, threadId: string, opts: Opts = {}): Promise<{ id: string }> {
  const res = await gmail.users.threads.trash({ userId: "me", id: threadId }, { signal: opts.signal });
  return { id: res.data.id ?? threadId };
}

export async function untrashThread(gmail: Gmail, threadId: string, opts: Opts = {}): Promise<{ id: string }> {
  const res = await gmail.users.threads.untrash({ userId: "me", id: threadId }, { signal: opts.signal });
  return { id: res.data.id ?? threadId };
}

/** Claude 標準コネクタの colorPreset と同じ値 → Gmail API の色 */
export const LABEL_COLOR_PRESETS = {
  LABEL_COLOR_PRESET_BLACK: ["#000000", "#ffffff"],
  LABEL_COLOR_PRESET_DARK_GRAY: ["#434343", "#ffffff"],
  LABEL_COLOR_PRESET_GRAY: ["#666666", "#ffffff"],
  LABEL_COLOR_PRESET_LIGHT_GRAY: ["#cccccc", "#000000"],
  LABEL_COLOR_PRESET_WHITE: ["#ffffff", "#000000"],
  LABEL_COLOR_PRESET_RED: ["#fb4c2f", "#ffffff"],
  LABEL_COLOR_PRESET_ORANGE: ["#ffad47", "#000000"],
  LABEL_COLOR_PRESET_YELLOW: ["#fad165", "#000000"],
  LABEL_COLOR_PRESET_GREEN: ["#16a765", "#ffffff"],
  LABEL_COLOR_PRESET_MINT: ["#43d692", "#000000"],
  LABEL_COLOR_PRESET_TEAL: ["#2da2bb", "#ffffff"],
  LABEL_COLOR_PRESET_BLUE: ["#4a86e8", "#ffffff"],
  LABEL_COLOR_PRESET_PURPLE: ["#a479e2", "#ffffff"],
  LABEL_COLOR_PRESET_PINK: ["#f691b2", "#000000"],
  LABEL_COLOR_PRESET_DARK_RED: ["#822111", "#ffffff"],
  LABEL_COLOR_PRESET_DARK_ORANGE: ["#a46a21", "#ffffff"],
  LABEL_COLOR_PRESET_DARK_GREEN: ["#076239", "#ffffff"],
  LABEL_COLOR_PRESET_DARK_BLUE: ["#1c4587", "#ffffff"],
  LABEL_COLOR_PRESET_DARK_PURPLE: ["#41236d", "#ffffff"],
  LABEL_COLOR_PRESET_DARK_PINK: ["#83334c", "#ffffff"],
  LABEL_COLOR_PRESET_BROWN: ["#7a4706", "#ffffff"],
} as const satisfies Record<string, readonly [string, string]>;
export type LabelColorPreset = keyof typeof LABEL_COLOR_PRESETS;

/** ラベルを作る。"A/B/C" のような入れ子で、親が無ければ先に作る(autoCreateParentLabels) */
export async function createLabel(
  gmail: Gmail,
  params: {
    displayName: string;
    autoCreateParentLabels?: boolean | undefined;
    colorPreset?: LabelColorPreset | undefined;
    labelListVisibility?: "labelShow" | "labelShowIfUnread" | "labelHide" | undefined;
    messageListVisibility?: "show" | "hide" | undefined;
  },
  opts: Opts = {},
): Promise<{ id: string; name: string; createdParents: string[] }> {
  const name = params.displayName.split("/").map((s) => s.trim()).filter(Boolean).join("/");
  if (!name) throw new UserFacingError("displayName is empty.");
  const existing = await gmail.users.labels.list({ userId: "me" }, { signal: opts.signal });
  const names = new Set((existing.data.labels ?? []).map((l) => l.name?.toLowerCase()));
  if (names.has(name.toLowerCase())) throw new UserFacingError(`Label '${name}' already exists.`);

  const createdParents: string[] = [];
  if (params.autoCreateParentLabels ?? true) {
    const parts = name.split("/");
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join("/");
      if (!names.has(parent.toLowerCase())) {
        await gmail.users.labels.create({ userId: "me", requestBody: { name: parent } }, { signal: opts.signal });
        names.add(parent.toLowerCase());
        createdParents.push(parent);
      }
    }
  }

  const color = params.colorPreset ? LABEL_COLOR_PRESETS[params.colorPreset] : undefined;
  const res = await gmail.users.labels.create(
    {
      userId: "me",
      requestBody: {
        name,
        labelListVisibility: params.labelListVisibility ?? "labelShow",
        messageListVisibility: params.messageListVisibility ?? "show",
        ...(color && { color: { backgroundColor: color[0], textColor: color[1] } }),
      },
    },
    { signal: opts.signal },
  );
  return { id: res.data.id ?? "", name: res.data.name ?? name, createdParents };
}

// ---------- フィルタ(design.md 10章: 標準コネクタにない機能。スコープ gmail.settings.basic が必要) ----------

export type FilterCriteria = {
  from?: string | undefined;
  to?: string | undefined;
  subject?: string | undefined;
  query?: string | undefined;
  negatedQuery?: string | undefined;
  hasAttachment?: boolean | undefined;
  excludeChats?: boolean | undefined;
  size?: number | undefined;
  sizeComparison?: "larger" | "smaller" | undefined;
};

export type FilterAction = {
  addLabelIds?: string[] | undefined;
  removeLabelIds?: string[] | undefined;
  forward?: string | undefined;
};

export type FilterInfo = { id: string; criteria: FilterCriteria; action: FilterAction };

function toFilterInfo(f: gmail_v1.Schema$Filter): FilterInfo {
  const c = f.criteria ?? {};
  const a = f.action ?? {};
  const pick = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined)) as T;
  return {
    id: f.id ?? "",
    criteria: pick({
      from: c.from ?? undefined,
      to: c.to ?? undefined,
      subject: c.subject ?? undefined,
      query: c.query ?? undefined,
      negatedQuery: c.negatedQuery ?? undefined,
      hasAttachment: c.hasAttachment ?? undefined,
      excludeChats: c.excludeChats ?? undefined,
      size: c.size ?? undefined,
      sizeComparison: (c.sizeComparison as FilterCriteria["sizeComparison"]) ?? undefined,
    }),
    action: pick({
      addLabelIds: a.addLabelIds ?? undefined,
      removeLabelIds: a.removeLabelIds ?? undefined,
      forward: a.forward ?? undefined,
    }),
  };
}

export async function listFilters(gmail: Gmail, opts: Opts = {}): Promise<FilterInfo[]> {
  const res = await gmail.users.settings.filters.list({ userId: "me" }, { signal: opts.signal });
  return (res.data.filter ?? []).map(toFilterInfo);
}

export async function createFilter(gmail: Gmail, criteria: FilterCriteria, action: FilterAction, opts: Opts = {}): Promise<FilterInfo> {
  if (!Object.values(criteria).some((v) => v !== undefined)) throw new UserFacingError("At least one filter criterion is required.");
  if (!Object.values(action).some((v) => (Array.isArray(v) ? v.length > 0 : v !== undefined))) {
    throw new UserFacingError("At least one filter action is required.");
  }
  const res = await gmail.users.settings.filters.create({ userId: "me", requestBody: { criteria, action } }, { signal: opts.signal });
  return toFilterInfo(res.data);
}

export async function deleteFilter(gmail: Gmail, filterId: string, opts: Opts = {}): Promise<{ id: string; deleted: true }> {
  await gmail.users.settings.filters.delete({ userId: "me", id: filterId }, { signal: opts.signal });
  return { id: filterId, deleted: true };
}
