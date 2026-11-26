import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  DRAFT_VIEWS,
  MESSAGE_FORMATS,
  THREAD_VIEWS,
  getAttachment,
  getMessage,
  getThread,
  listDrafts,
  listLabels,
  searchThreads,
  type DraftSummary,
  type ThreadSummary,
} from "../providers/google/gmail.js";
import { mergeByDate } from "../routing/merge.js";
import type { MultiAccountResult } from "../routing/types.js";
import { UserFacingError } from "../errors.js";
import {
  callAccounts,
  callOne,
  readMultiAccountArg,
  rawResult,
  readSingleAccountArg,
  resolveMulti,
  resolveSingle,
  runTool,
  type ToolDeps,
} from "./common.js";

// ---------- gmail_search_threads ----------

export const searchThreadsInput = {
  account: readMultiAccountArg,
  query: z
    .string()
    .optional()
    .describe("Gmail search query (same syntax as the Gmail search box, e.g. 'from:alice newer_than:7d'). If omitted, lists recent threads."),
  pageSize: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe("Maximum number of threads to return in total (across all targeted accounts). Default 20, max 50."),
  pageToken: z
    .string()
    .optional()
    .describe("Page token from a previous call's nextPageTokens. Only valid when `account` is a single alias."),
  includeTrash: z.boolean().optional().describe("Include threads in Trash. Default false."),
  view: z
    .enum(THREAD_VIEWS)
    .optional()
    .describe(
      "THREAD_VIEW_MINIMAL (default): subject, snippet, sender, recipients, date, labels. " +
        "THREAD_VIEW_METADATA_ONLY: no subject/snippet. THREAD_VIEW_SUMMARY: only the latest message per thread. " +
        "THREAD_VIEW_IDS_ONLY: thread ids only.",
    ),
};

const SearchArgs = z.object(searchThreadsInput);
type SearchArgs = z.infer<typeof SearchArgs>;

export type SearchThreadsOutput = MultiAccountResult<ThreadSummary> & {
  /** アカウントごとの次ページトークン。単一アカウント指定時にだけ pageToken として渡せる */
  nextPageTokens: Record<string, string>;
};

export async function searchThreadsHandler(deps: ToolDeps, args: SearchArgs): Promise<SearchThreadsOutput> {
  const accounts = resolveMulti(deps, args.account);
  if (args.pageToken && accounts.length > 1) {
    throw new UserFacingError("pageToken can only be used with a single account alias.");
  }
  const pageSize = args.pageSize ?? 20;

  const { ok, errors } = await callAccounts(deps, accounts, (account, signal) =>
    searchThreads(
      deps.gmailFor(account),
      account.email,
      { query: args.query, pageSize, pageToken: args.pageToken, includeTrash: args.includeTrash, view: args.view },
      signal,
    ),
  );

  const { results, truncated } = mergeByDate(
    ok.map(({ account, value }) => ({ account, items: value.threads, hasMore: Boolean(value.nextPageToken) })),
    (t) => (t.latestDate ? Date.parse(t.latestDate) : undefined),
    { perAccount: pageSize, total: pageSize },
  );

  const nextPageTokens: Record<string, string> = {};
  for (const { account, value } of ok) if (value.nextPageToken) nextPageTokens[account] = value.nextPageToken;

  return { results, errors, truncated, nextPageTokens };
}

// ---------- gmail_get_thread ----------

export const getThreadInput = {
  account: readSingleAccountArg,
  threadId: z.string().min(1).describe("The thread id (from gmail_search_threads results)."),
  messageFormat: z
    .enum(MESSAGE_FORMATS)
    .optional()
    .describe(
      "PLAIN_TEXT (default): plain text body (HTML converted if needed) and attachment info. " +
        "FULL_CONTENT: also the HTML body. MINIMAL: subject and snippet, no body. METADATA_ONLY: headers and labels only.",
    ),
};

const GetThreadArgs = z.object(getThreadInput);
type GetThreadArgs = z.infer<typeof GetThreadArgs>;

export async function getThreadHandler(deps: ToolDeps, args: GetThreadArgs) {
  const account = resolveSingle(deps, args.account);
  const thread = await callOne(deps, account, (acc, signal) =>
    getThread(deps.gmailFor(acc), acc.email, args.threadId, args.messageFormat, signal),
  );
  return { account: account.alias, thread };
}

// ---------- gmail_get_message ----------

export const getMessageInput = {
  account: readSingleAccountArg,
  messageId: z.string().min(1).describe("The message id (from gmail_search_threads or gmail_get_thread)."),
  messageFormat: getThreadInput.messageFormat,
};
const GetMessageArgs = z.object(getMessageInput);

export async function getMessageHandler(deps: ToolDeps, args: z.infer<typeof GetMessageArgs>) {
  const account = resolveSingle(deps, args.account);
  const message = await callOne(deps, account, (acc, signal) =>
    getMessage(deps.gmailFor(acc), acc.email, args.messageId, args.messageFormat, signal),
  );
  return { account: account.alias, message };
}

// ---------- gmail_list_drafts ----------

export const listDraftsInput = {
  account: readMultiAccountArg,
  query: z.string().optional().describe("Gmail search query to filter drafts (same syntax as gmail_search_threads)."),
  pageSize: z.number().int().min(1).max(50).optional().describe("Maximum drafts to return in total. Default 20, max 50."),
  pageToken: z.string().optional().describe("Page token from nextPageTokens. Only valid with a single account alias."),
  view: z
    .enum(DRAFT_VIEWS)
    .optional()
    .describe("DRAFT_VIEW_METADATA_ONLY (default): recipients and date. DRAFT_VIEW_FULL: also subject and plain text body."),
};
const ListDraftsArgs = z.object(listDraftsInput);

export async function listDraftsHandler(
  deps: ToolDeps,
  args: z.infer<typeof ListDraftsArgs>,
): Promise<MultiAccountResult<DraftSummary> & { nextPageTokens: Record<string, string> }> {
  const accounts = resolveMulti(deps, args.account);
  if (args.pageToken && accounts.length > 1) throw new UserFacingError("pageToken can only be used with a single account alias.");
  const pageSize = args.pageSize ?? 20;
  const { ok, errors } = await callAccounts(deps, accounts, (acc, signal) =>
    listDrafts(deps.gmailFor(acc), acc.email, { query: args.query, pageSize, pageToken: args.pageToken, view: args.view }, signal),
  );
  const { results, truncated } = mergeByDate(
    ok.map(({ account, value }) => ({ account, items: value.drafts, hasMore: Boolean(value.nextPageToken) })),
    (d) => (d.date ? Date.parse(d.date) : undefined),
    { perAccount: pageSize, total: pageSize },
  );
  const nextPageTokens: Record<string, string> = {};
  for (const { account, value } of ok) if (value.nextPageToken) nextPageTokens[account] = value.nextPageToken;
  return { results, errors, truncated, nextPageTokens };
}

// ---------- gmail_list_labels ----------

export const listLabelsInput = { account: readSingleAccountArg };

export async function listLabelsHandler(deps: ToolDeps, args: { account?: string | undefined }) {
  const account = resolveSingle(deps, args.account);
  const labels = await callOne(deps, account, (acc, signal) => listLabels(deps.gmailFor(acc), signal));
  return { account: account.alias, labels };
}

// ---------- gmail_download_attachment ----------

/** これを超える添付は返さない(MCP の応答と Claude のコンテキストに載せられる現実的な上限) */
export const MAX_ATTACHMENT_DOWNLOAD_BYTES = 12 * 1024 * 1024;
/** テキストとして返す上限 */
const MAX_ATTACHMENT_TEXT_CHARS = 200_000;

const TEXT_MIME = /^(text\/|application\/(json|xml|csv|x-ndjson|javascript|x-yaml|yaml))/i;

export const downloadAttachmentInput = {
  account: readSingleAccountArg,
  messageId: z.string().min(1).describe("The email's message id."),
  attachmentId: z.string().min(1).describe("The attachment id listed by gmail_get_message / gmail_get_thread."),
  filename: z.string().optional().describe("The attachment's file name (optional, for display)."),
  mimeType: z.string().optional().describe("The attachment's MIME type (optional; looked up from the message if omitted)."),
};
const DownloadArgs = z.object(downloadAttachmentInput);

export async function downloadAttachmentHandler(deps: ToolDeps, args: z.infer<typeof DownloadArgs>) {
  const account = resolveSingle(deps, args.account);
  const { data, attachment } = await callOne(deps, account, (acc, signal) =>
    getAttachment(deps.gmailFor(acc), args.messageId, args.attachmentId, signal),
  );
  const filename = args.filename ?? attachment?.filename ?? "attachment";
  const mimeType = args.mimeType ?? attachment?.mimeType ?? "application/octet-stream";
  if (data.length > MAX_ATTACHMENT_DOWNLOAD_BYTES) {
    throw new UserFacingError(`Attachment is ${data.length} bytes, over the ${MAX_ATTACHMENT_DOWNLOAD_BYTES}-byte limit.`);
  }
  const meta = { account: account.alias, messageId: args.messageId, filename, mimeType, size: data.length };
  if (TEXT_MIME.test(mimeType)) {
    const text = data.toString("utf8");
    return {
      ...meta,
      text: text.length > MAX_ATTACHMENT_TEXT_CHARS ? `${text.slice(0, MAX_ATTACHMENT_TEXT_CHARS)}\n…[truncated]` : text,
    };
  }
  // バイナリは MCP の埋め込みリソース(base64)として返す。画像はクライアントが表示できるよう image として返す
  const blob = data.toString("base64");
  return rawResult({
    content: [
      { type: "text", text: JSON.stringify(meta, null, 2) },
      mimeType.startsWith("image/")
        ? { type: "image", data: blob, mimeType }
        : {
            type: "resource",
            resource: {
              uri: `gmail-attachment://${encodeURIComponent(account.alias)}/${encodeURIComponent(args.messageId)}/${encodeURIComponent(filename)}`,
              mimeType,
              blob,
            },
          },
    ],
  });
}

// ---------- registration ----------

export function registerGmailTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "gmail_search_threads",
    {
      title: "Search Gmail threads (multi-account)",
      description:
        "Searches Gmail threads in one or more connected accounts. Call list_accounts first to see aliases. " +
        'Pass account="all" or "group:<name>" to search several accounts at once; results are merged newest first, ' +
        'and every thread carries the "account" it belongs to. Failures in some accounts are reported in "errors" ' +
        "without failing the whole call. Use gmail_get_thread with the same account to read a thread.",
      inputSchema: searchThreadsInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => runTool("gmail_search_threads", () => searchThreadsHandler(deps, args)),
  );

  server.registerTool(
    "gmail_get_thread",
    {
      title: "Get a Gmail thread",
      description:
        "Retrieves all messages of a Gmail thread (drafts excluded) from one account. " +
        'Pass the "account" value that came with the thread in gmail_search_threads results.',
      inputSchema: getThreadInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => runTool("gmail_get_thread", () => getThreadHandler(deps, args)),
  );

  server.registerTool(
    "gmail_get_message",
    {
      title: "Get a Gmail message",
      description:
        "Retrieves one Gmail message by id (drafts are not supported; use gmail_list_drafts). " +
        'Pass the "account" that came with the message in search results.',
      inputSchema: getMessageInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => runTool("gmail_get_message", () => getMessageHandler(deps, args)),
  );

  server.registerTool(
    "gmail_list_drafts",
    {
      title: "List Gmail drafts (multi-account)",
      description:
        'Lists drafts in one or more accounts. account="all" or "group:<name>" merges drafts newest first; ' +
        'each draft carries its "account".',
      inputSchema: listDraftsInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => runTool("gmail_list_drafts", () => listDraftsHandler(deps, args)),
  );

  server.registerTool(
    "gmail_list_labels",
    {
      title: "List Gmail labels",
      description:
        "Lists the labels (id and display name) of one account. Label ids differ per account, so call this for the account " +
        "you will label in. System labels DRAFT and SENT cannot be set.",
      inputSchema: listLabelsInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => runTool("gmail_list_labels", () => listLabelsHandler(deps, args)),
  );

  server.registerTool(
    "gmail_download_attachment",
    {
      title: "Download a Gmail attachment",
      description:
        "Returns the contents of an email attachment: text for text-like files, otherwise the file as an embedded resource. " +
        `Files over ${MAX_ATTACHMENT_DOWNLOAD_BYTES / 1024 / 1024} MB are refused.`,
      inputSchema: downloadAttachmentInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => runTool("gmail_download_attachment", () => downloadAttachmentHandler(deps, args)),
  );
}
