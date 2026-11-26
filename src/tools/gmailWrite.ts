import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { assertPlainEmails } from "../providers/google/compose.js";
import {
  LABEL_COLOR_PRESETS,
  createDraft,
  createFilter,
  createLabel,
  deleteFilter,
  listFilters,
  forward,
  modifyThreadLabels,
  reply,
  sendMessage,
  trashThread,
  untrashThread,
  updateDraft,
  type LabelColorPreset,
} from "../providers/google/gmailWrite.js";
import { UserFacingError } from "../errors.js";
import { callOne, readSingleAccountArg, resolveSingle, resolveWrite, runTool, writeAccountArg, type ToolDeps } from "./common.js";

/*
 * Gmail の書き込み系ツール(ロードマップのステップ2)。
 * すべて account は単一エイリアスの明示が必須で、アカウントの permissions.gmail が "write" でなければ拒否する。
 * 引数名は Claude 標準 Gmail コネクタに揃えている。
 */

// ---------- 共通の引数 ----------

const emailList = (what: string) =>
  z.array(z.string()).optional().describe(`${what}. Each item MUST be a plain email address (e.g. "user@example.com").`);

const attachmentSchema = z.object({
  content: z.string().min(1).describe("Base64-encoded file content."),
  filename: z.string().optional().describe('File name shown to recipients, e.g. "invoice.pdf".'),
  mimeType: z.string().optional().describe('IANA MIME type. Defaults to "application/octet-stream".'),
  inline: z
    .boolean()
    .optional()
    .describe('Show inside htmlBody via <img src="cid:attN"> (N = zero-based position in attachments). Default false.'),
});
const attachmentsArg = z
  .array(attachmentSchema)
  .optional()
  .describe("Attachments (combined max 25MB). For larger files, upload to Drive and link instead.");

const bodyArg = z
  .string()
  .optional()
  .describe("Plain text body. Do NOT use Markdown. If htmlBody is also given, this is the plain-text alternative.");
const htmlBodyArg = z.string().optional().describe("HTML body for rich formatting.");
const signatureArg = z.boolean().optional().describe("Append the account's Gmail signature. Default false.");

type Recipients = { to?: string[] | undefined; cc?: string[] | undefined; bcc?: string[] | undefined };
function checkedRecipients(args: Recipients) {
  return {
    to: assertPlainEmails(args.to, "to"),
    cc: assertPlainEmails(args.cc, "cc"),
    bcc: assertPlainEmails(args.bcc, "bcc"),
  };
}

// ---------- 下書き ----------

export const createDraftInput = {
  account: writeAccountArg,
  to: emailList("Primary recipients"),
  cc: emailList("Cc recipients"),
  bcc: emailList("Bcc recipients"),
  subject: z.string().optional().describe("Subject line. For replies, defaults to 'Re: <original subject>'."),
  body: bodyArg,
  htmlBody: htmlBodyArg,
  attachments: attachmentsArg,
  replyToMessageId: z
    .string()
    .optional()
    .describe("Make this draft a reply to that message (threaded, with the original quoted). The message must be in the same account."),
  includeSignature: signatureArg,
};
const CreateDraftArgs = z.object(createDraftInput);

export async function createDraftHandler(deps: ToolDeps, args: z.infer<typeof CreateDraftArgs>) {
  const account = resolveWrite(deps, args.account, "gmail");
  const recipients = checkedRecipients(args);
  const draft = await callOne(deps, account, (acc, signal) =>
    createDraft(deps.gmailFor(acc), acc.email, { ...args, ...recipients }, { signal }),
  );
  return { account: account.alias, draft };
}

export const updateDraftInput = {
  account: writeAccountArg,
  draftId: z.string().min(1).describe("The draft to update (from gmail_list_drafts or gmail_create_draft)."),
  to: emailList("Primary recipients. Omitted or empty keeps the existing ones"),
  cc: emailList("Cc recipients. Omitted or empty keeps the existing ones"),
  bcc: emailList("Bcc recipients. Omitted or empty keeps the existing ones"),
  subject: z.string().optional().describe("New subject. Omitted or empty keeps the existing subject."),
  body: z
    .string()
    .optional()
    .describe("New plain text body. If given without htmlBody, the existing HTML body is cleared. If both are omitted, the body is kept."),
  htmlBody: z
    .string()
    .optional()
    .describe("New HTML body. If given without body, the plain text is regenerated from the HTML."),
  attachments: attachmentsArg.describe(
    "WARNING: attachments are NOT merged. Existing attachments are removed unless re-provided here.",
  ),
};
const UpdateDraftArgs = z.object(updateDraftInput);

export async function updateDraftHandler(deps: ToolDeps, args: z.infer<typeof UpdateDraftArgs>) {
  const account = resolveWrite(deps, args.account, "gmail");
  const recipients = checkedRecipients(args);
  const draft = await callOne(deps, account, (acc, signal) =>
    updateDraft(deps.gmailFor(acc), acc.email, args.draftId, { ...args, ...recipients }, { signal }),
  );
  return { account: account.alias, draft };
}

// ---------- 送信・返信・転送 ----------

export const sendMessageInput = {
  account: writeAccountArg,
  draftId: z.string().optional().describe("Send this existing draft as is (other content fields are ignored)."),
  to: emailList("Primary recipients (required unless draftId is given)"),
  cc: emailList("Cc recipients"),
  bcc: emailList("Bcc recipients"),
  subject: z.string().optional().describe("Subject line."),
  body: bodyArg,
  htmlBody: htmlBodyArg,
  attachments: attachmentsArg,
  replyThreadId: z.string().optional().describe("Thread this message under an existing thread of the same account."),
  replyToMessageId: z.string().optional().describe("Thread this message as a reply to that message of the same account."),
  includeSignature: signatureArg,
};
const SendArgs = z.object(sendMessageInput);

export async function sendMessageHandler(deps: ToolDeps, args: z.infer<typeof SendArgs>) {
  const account = resolveWrite(deps, args.account, "gmail");
  const recipients = checkedRecipients(args);
  const message = await callOne(deps, account, (acc, signal) =>
    sendMessage(deps.gmailFor(acc), acc.email, { ...args, ...recipients }, { signal }),
  );
  return { account: account.alias, from: account.email, message };
}

export const replyInput = {
  account: writeAccountArg,
  messageId: z
    .string()
    .min(1)
    .describe("The message to reply to (usually the latest message of the thread, from gmail_get_thread)."),
  replyAll: z.boolean().optional().describe("Reply to all recipients. Default false."),
  to: emailList("Overrides the default reply recipients"),
  cc: emailList("Overrides the default Cc recipients"),
  bcc: emailList("Bcc recipients"),
  body: bodyArg,
  htmlBody: htmlBodyArg,
  attachments: attachmentsArg,
  includeSignature: signatureArg,
};
const ReplyArgs = z.object(replyInput);

export async function replyHandler(deps: ToolDeps, args: z.infer<typeof ReplyArgs>) {
  const account = resolveWrite(deps, args.account, "gmail");
  const recipients = checkedRecipients(args);
  const message = await callOne(deps, account, (acc, signal) =>
    reply(deps.gmailFor(acc), acc.email, { ...args, ...recipients }, { signal }),
  );
  return { account: account.alias, from: account.email, message };
}

export const forwardInput = {
  account: writeAccountArg,
  messageId: z.string().min(1).describe("The message to forward (from gmail_get_thread)."),
  to: emailList("Primary recipients"),
  cc: emailList("Cc recipients"),
  bcc: emailList("Bcc recipients"),
  forwardText: z.string().optional().describe("Plain text comment placed before the forwarded message. No Markdown."),
  htmlBody: z.string().optional().describe("HTML comment placed before the forwarded message."),
  attachments: attachmentsArg.describe("Extra attachments, added to the original message's attachments (combined max 25MB)."),
  includeSignature: signatureArg,
};
const ForwardArgs = z.object(forwardInput);

export async function forwardHandler(deps: ToolDeps, args: z.infer<typeof ForwardArgs>) {
  const account = resolveWrite(deps, args.account, "gmail");
  const recipients = checkedRecipients(args);
  const message = await callOne(deps, account, (acc, signal) =>
    forward(deps.gmailFor(acc), acc.email, { ...args, ...recipients }, { signal }),
  );
  return { account: account.alias, from: account.email, message };
}

// ---------- ラベル・ゴミ箱・迷惑メール ----------

const threadIdArg = z.string().min(1).describe("The thread id (from gmail_search_threads, same account).");
const labelIdsArg = z
  .array(z.string().min(1))
  .min(1)
  .describe("Label ids (system ids like INBOX, STARRED, UNREAD, IMPORTANT, or user label ids from gmail_list_labels). Not names.");

export const labelThreadInput = { account: writeAccountArg, threadId: threadIdArg, labelIds: labelIdsArg };
const LabelArgs = z.object(labelThreadInput);

/** TRASH / SPAM はラベル操作ではなく専用ツールで扱う(標準コネクタと同じ) */
function rejectSpecialLabels(labelIds: string[]): void {
  const special = labelIds.filter((l) => l === "TRASH" || l === "SPAM" || l === "DRAFT" || l === "SENT");
  if (special.length) {
    throw new UserFacingError(
      `Labels ${special.join(", ")} cannot be set here. Use gmail_trash_thread / gmail_mark_thread_spam instead (DRAFT and SENT are read-only).`,
    );
  }
}

export async function labelThreadHandler(deps: ToolDeps, args: z.infer<typeof LabelArgs>, mode: "add" | "remove") {
  const account = resolveWrite(deps, args.account, "gmail");
  rejectSpecialLabels(args.labelIds);
  const thread = await callOne(deps, account, (acc, signal) =>
    modifyThreadLabels(deps.gmailFor(acc), args.threadId, mode === "add" ? { add: args.labelIds } : { remove: args.labelIds }, { signal }),
  );
  return { account: account.alias, thread };
}

export const createLabelInput = {
  account: writeAccountArg,
  displayName: z.string().min(1).describe("Label name. Use '/' for nesting, e.g. 'Projects/Alpha/Sprint-1'."),
  autoCreateParentLabels: z.boolean().optional().describe("Create missing parent labels for nested names. Default true."),
  colorPreset: z
    .enum(Object.keys(LABEL_COLOR_PRESETS) as [LabelColorPreset, ...LabelColorPreset[]])
    .optional()
    .describe("Color preset for the label."),
  labelListVisibility: z
    .enum(["LABEL_SHOW", "LABEL_SHOW_IF_UNREAD", "LABEL_HIDE"])
    .optional()
    .describe("Visibility in the label list. Default LABEL_SHOW."),
  messageListVisibility: z.enum(["SHOW", "HIDE"]).optional().describe("Visibility in the message list. Default SHOW."),
};
const CreateLabelArgs = z.object(createLabelInput);

export async function createLabelHandler(deps: ToolDeps, args: z.infer<typeof CreateLabelArgs>) {
  const account = resolveWrite(deps, args.account, "gmail");
  const listVis = { LABEL_SHOW: "labelShow", LABEL_SHOW_IF_UNREAD: "labelShowIfUnread", LABEL_HIDE: "labelHide" } as const;
  const msgVis = { SHOW: "show", HIDE: "hide" } as const;
  const label = await callOne(deps, account, (acc, signal) =>
    createLabel(
      deps.gmailFor(acc),
      {
        displayName: args.displayName,
        autoCreateParentLabels: args.autoCreateParentLabels,
        colorPreset: args.colorPreset,
        labelListVisibility: args.labelListVisibility && listVis[args.labelListVisibility],
        messageListVisibility: args.messageListVisibility && msgVis[args.messageListVisibility],
      },
      { signal },
    ),
  );
  return { account: account.alias, label };
}

export const threadOnlyInput = { account: writeAccountArg, threadId: threadIdArg };
const ThreadOnlyArgs = z.object(threadOnlyInput);
type ThreadAction = "trash" | "untrash" | "spam" | "unspam";

export async function threadActionHandler(deps: ToolDeps, args: z.infer<typeof ThreadOnlyArgs>, action: ThreadAction) {
  const account = resolveWrite(deps, args.account, "gmail");
  const result = await callOne(deps, account, (acc, signal) => {
    const gmail = deps.gmailFor(acc);
    switch (action) {
      case "trash":
        return trashThread(gmail, args.threadId, { signal });
      case "untrash":
        return untrashThread(gmail, args.threadId, { signal });
      case "spam":
        return modifyThreadLabels(gmail, args.threadId, { add: ["SPAM"], remove: ["INBOX"] }, { signal });
      case "unspam":
        return modifyThreadLabels(gmail, args.threadId, { add: ["INBOX"], remove: ["SPAM"] }, { signal });
    }
  });
  return { account: account.alias, thread: result };
}

// ---------- フィルタ ----------

const FILTER_SCOPE_NOTE =
  "Needs the optional Gmail filter permission: add the account with `account add --gmail-filters` (or `account reauth --gmail-filters`).";

export const listFiltersInput = { account: readSingleAccountArg };

export async function listFiltersHandler(deps: ToolDeps, args: { account?: string | undefined }) {
  const account = resolveSingle(deps, args.account);
  const filters = await callOne(deps, account, (acc, signal) => listFilters(deps.gmailFor(acc), { signal }));
  return { account: account.alias, filters };
}

export const createFilterInput = {
  account: writeAccountArg,
  from: z.string().optional().describe("Match sender (Gmail search syntax allowed, e.g. 'news@example.com')."),
  to: z.string().optional().describe("Match recipient."),
  subject: z.string().optional().describe("Match words in the subject."),
  query: z.string().optional().describe("Match a Gmail search query (e.g. 'has:attachment larger:5M')."),
  negatedQuery: z.string().optional().describe("Exclude messages matching this query."),
  hasAttachment: z.boolean().optional().describe("Only messages with attachments."),
  addLabelIds: z
    .array(z.string())
    .optional()
    .describe("Label ids to add (gmail_list_labels). Use STARRED / IMPORTANT / TRASH etc. for system actions."),
  removeLabelIds: z
    .array(z.string())
    .optional()
    .describe("Label ids to remove. ['INBOX'] = skip the inbox (archive), ['UNREAD'] = mark as read."),
  forward: z
    .string()
    .optional()
    .describe("Forward matching mail to this address. It must already be a verified forwarding address in Gmail settings."),
};
const CreateFilterArgs = z.object(createFilterInput);

export async function createFilterHandler(deps: ToolDeps, args: z.infer<typeof CreateFilterArgs>) {
  const account = resolveWrite(deps, args.account, "gmail");
  if (args.forward) assertPlainEmails([args.forward], "forward");
  const filter = await callOne(deps, account, (acc, signal) =>
    createFilter(
      deps.gmailFor(acc),
      {
        from: args.from,
        to: args.to,
        subject: args.subject,
        query: args.query,
        negatedQuery: args.negatedQuery,
        hasAttachment: args.hasAttachment,
      },
      { addLabelIds: args.addLabelIds, removeLabelIds: args.removeLabelIds, forward: args.forward },
      { signal },
    ),
  );
  return { account: account.alias, filter };
}

export const deleteFilterInput = {
  account: writeAccountArg,
  filterId: z.string().min(1).describe("Filter id from gmail_list_filters."),
};
const DeleteFilterArgs = z.object(deleteFilterInput);

export async function deleteFilterHandler(deps: ToolDeps, args: z.infer<typeof DeleteFilterArgs>) {
  const account = resolveWrite(deps, args.account, "gmail");
  const result = await callOne(deps, account, (acc, signal) => deleteFilter(deps.gmailFor(acc), args.filterId, { signal }));
  return { account: account.alias, ...result };
}

// ---------- registration ----------

const WRITE_NOTE =
  'Requires "account": exactly one alias (no "all", no groups, no omission). Fails if that account is read-only.';

export function registerGmailWriteTools(server: McpServer, deps: ToolDeps): void {
  const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
  const destructive = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;

  server.registerTool(
    "gmail_create_draft",
    {
      title: "Create a Gmail draft",
      description: `Creates a draft in the given account (nothing is sent). Set replyToMessageId to draft a threaded reply. ${WRITE_NOTE}`,
      inputSchema: createDraftInput,
      annotations: write,
    },
    async (args) => runTool("gmail_create_draft", () => createDraftHandler(deps, args)),
  );
  server.registerTool(
    "gmail_update_draft",
    {
      title: "Update a Gmail draft",
      description: `Updates a draft with merge semantics (omitted fields are kept). Attachments are NOT merged. ${WRITE_NOTE}`,
      inputSchema: updateDraftInput,
      annotations: write,
    },
    async (args) => runTool("gmail_update_draft", () => updateDraftHandler(deps, args)),
  );
  server.registerTool(
    "gmail_send_message",
    {
      title: "Send an email",
      description:
        `Sends an email immediately from the given account (or sends an existing draft with draftId). ` +
        `Double-check the account: the email is sent from that account's address. ${WRITE_NOTE}`,
      inputSchema: sendMessageInput,
      annotations: destructive,
    },
    async (args) => runTool("gmail_send_message", () => sendMessageHandler(deps, args)),
  );
  server.registerTool(
    "gmail_reply",
    {
      title: "Reply to an email",
      description:
        `Replies (or replies all) to a message, threaded, quoting the original. Use the account the message belongs to; ` +
        `the reply is sent from that account. ${WRITE_NOTE}`,
      inputSchema: replyInput,
      annotations: destructive,
    },
    async (args) => runTool("gmail_reply", () => replyHandler(deps, args)),
  );
  server.registerTool(
    "gmail_forward",
    {
      title: "Forward an email",
      description: `Forwards a message with its attachments, optionally with a comment. ${WRITE_NOTE}`,
      inputSchema: forwardInput,
      annotations: destructive,
    },
    async (args) => runTool("gmail_forward", () => forwardHandler(deps, args)),
  );
  server.registerTool(
    "gmail_label_thread",
    {
      title: "Add labels to a thread",
      description: `Adds labels (by id, see gmail_list_labels for the same account) to every message in a thread. ${WRITE_NOTE}`,
      inputSchema: labelThreadInput,
      annotations: write,
    },
    async (args) => runTool("gmail_label_thread", () => labelThreadHandler(deps, args, "add")),
  );
  server.registerTool(
    "gmail_unlabel_thread",
    {
      title: "Remove labels from a thread",
      description: `Removes labels (by id) from every message in a thread. Removing INBOX archives the thread. ${WRITE_NOTE}`,
      inputSchema: labelThreadInput,
      annotations: write,
    },
    async (args) => runTool("gmail_unlabel_thread", () => labelThreadHandler(deps, args, "remove")),
  );
  server.registerTool(
    "gmail_create_label",
    {
      title: "Create a Gmail label",
      description: `Creates a label (nested names with '/' supported). ${WRITE_NOTE}`,
      inputSchema: createLabelInput,
      annotations: write,
    },
    async (args) => runTool("gmail_create_label", () => createLabelHandler(deps, args)),
  );
  server.registerTool(
    "gmail_trash_thread",
    {
      title: "Move a thread to Trash",
      description: `Moves a whole thread to Trash (recoverable with gmail_untrash_thread for 30 days). ${WRITE_NOTE}`,
      inputSchema: threadOnlyInput,
      annotations: destructive,
    },
    async (args) => runTool("gmail_trash_thread", () => threadActionHandler(deps, args, "trash")),
  );
  server.registerTool(
    "gmail_untrash_thread",
    {
      title: "Restore a thread from Trash",
      description: `Moves a thread out of Trash. ${WRITE_NOTE}`,
      inputSchema: threadOnlyInput,
      annotations: write,
    },
    async (args) => runTool("gmail_untrash_thread", () => threadActionHandler(deps, args, "untrash")),
  );
  server.registerTool(
    "gmail_mark_thread_spam",
    {
      title: "Mark a thread as spam",
      description: `Marks a whole thread as spam. ${WRITE_NOTE}`,
      inputSchema: threadOnlyInput,
      annotations: destructive,
    },
    async (args) => runTool("gmail_mark_thread_spam", () => threadActionHandler(deps, args, "spam")),
  );
  server.registerTool(
    "gmail_unmark_thread_spam",
    {
      title: "Unmark a thread as spam",
      description: `Moves a thread out of Spam back to the inbox. ${WRITE_NOTE}`,
      inputSchema: threadOnlyInput,
      annotations: write,
    },
    async (args) => runTool("gmail_unmark_thread_spam", () => threadActionHandler(deps, args, "unspam")),
  );
  server.registerTool(
    "gmail_list_filters",
    {
      title: "List Gmail filters",
      description: `Lists the Gmail filters of one account. ${FILTER_SCOPE_NOTE}`,
      inputSchema: listFiltersInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => runTool("gmail_list_filters", () => listFiltersHandler(deps, args)),
  );
  server.registerTool(
    "gmail_create_filter",
    {
      title: "Create a Gmail filter",
      description:
        `Creates a Gmail filter that applies to future incoming mail (criteria + actions such as label, archive, mark read, forward). ` +
        `${FILTER_SCOPE_NOTE} ${WRITE_NOTE}`,
      inputSchema: createFilterInput,
      annotations: write,
    },
    async (args) => runTool("gmail_create_filter", () => createFilterHandler(deps, args)),
  );
  server.registerTool(
    "gmail_delete_filter",
    {
      title: "Delete a Gmail filter",
      description: `Deletes a Gmail filter. ${FILTER_SCOPE_NOTE} ${WRITE_NOTE}`,
      inputSchema: deleteFilterInput,
      annotations: destructive,
    },
    async (args) => runTool("gmail_delete_filter", () => deleteFilterHandler(deps, args)),
  );
}
