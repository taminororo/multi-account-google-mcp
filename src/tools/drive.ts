import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  RECENT_ORDERS,
  SHARE_ROLES,
  copyFile,
  createFile,
  getFileMetadata,
  listRecentFiles,
  readFileContent,
  recentTime,
  searchFiles,
  shareFile,
  trashFile,
  updateFile,
  type DriveFile,
  type DriveFilePage,
  type RecentOrder,
} from "../providers/google/drive.js";
import { mergeByDate } from "../routing/merge.js";
import type { MultiAccountResult } from "../routing/types.js";
import type { Account } from "../store/schema.js";
import { UserFacingError } from "../errors.js";
import {
  callAccounts,
  callOne,
  readMultiAccountArg,
  readSingleAccountArg,
  resolveMulti,
  resolveSingle,
  resolveWrite,
  runTool,
  writeAccountArg,
  type ToolDeps,
} from "./common.js";

export type DriveListOutput = MultiAccountResult<DriveFile> & {
  /** アカウントごとの次ページトークン。単一アカウント指定時にだけ pageToken として渡せる */
  nextPageTokens: Record<string, string>;
};

/** 複数アカウントの一覧を集めて並べる。search と recent で共通 */
async function listAcrossAccounts(
  deps: ToolDeps,
  accountSpec: string | undefined,
  pageSize: number,
  pageToken: string | undefined,
  fetch: (account: Account, signal: AbortSignal) => Promise<DriveFilePage>,
  getTime: (f: DriveFile) => number | undefined,
): Promise<DriveListOutput> {
  const accounts = resolveMulti(deps, accountSpec);
  if (pageToken && accounts.length > 1) {
    throw new UserFacingError("pageToken can only be used with a single account alias.");
  }
  const { ok, errors } = await callAccounts(deps, accounts, fetch);
  const { results, truncated } = mergeByDate(
    ok.map(({ account, value }) => ({ account, items: value.files, hasMore: Boolean(value.nextPageToken) })),
    getTime,
    { perAccount: pageSize, total: pageSize },
  );
  const nextPageTokens: Record<string, string> = {};
  for (const { account, value } of ok) if (value.nextPageToken) nextPageTokens[account] = value.nextPageToken;
  return { results, errors, truncated, nextPageTokens };
}

const pageTokenArg = z
  .string()
  .optional()
  .describe("Page token from a previous call's nextPageTokens. Only valid when `account` is a single alias.");

const fileIdArg = z.string().min(1).describe("The Drive file id (from drive_search_files / drive_list_recent_files).");

// ---------- drive_search_files ----------

export const searchFilesInput = {
  account: readMultiAccountArg,
  query: z
    .string()
    .optional()
    .describe(
      "Drive search query. Supports Drive API syntax (e.g. \"name contains 'report' and mimeType = 'application/pdf'\") " +
        "and the standard connector's aliases: `title` (→ name), `parentId = '<id>'`, `owner = '<email>'`. " +
        "Other supported terms: fullText contains, mimeType, modifiedTime, createdTime, viewedByMeTime, " +
        "'<email>' in readers/writers/owners, sharedWithMe, starred, trashed. Trashed files are excluded unless the query mentions trashed. " +
        "String values must be single-quoted.",
    ),
  pageSize: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("Maximum number of files to return in total (across all targeted accounts). Default 20, max 100."),
  pageToken: pageTokenArg,
  orderBy: z
    .string()
    .optional()
    .describe(
      "Sort order passed to each account, e.g. 'modifiedTime desc' or 'viewedByMeTime desc'. Ignored for fullText queries. " +
        "When several accounts are searched, the merged results are ordered newest first by modifiedTime (or viewedByMeTime if requested).",
    ),
};
const SearchFilesArgs = z.object(searchFilesInput);

export async function searchFilesHandler(deps: ToolDeps, args: z.infer<typeof SearchFilesArgs>): Promise<DriveListOutput> {
  const pageSize = args.pageSize ?? 20;
  const byViewed = args.orderBy?.trim().startsWith("viewedByMeTime");
  return listAcrossAccounts(
    deps,
    args.account,
    pageSize,
    args.pageToken,
    (account, signal) =>
      searchFiles(
        deps.driveFor(account),
        account.email,
        { query: args.query, pageSize, pageToken: args.pageToken, orderBy: args.orderBy },
        signal,
      ),
    (f) => {
      const t = byViewed ? f.viewedByMeTime : f.modifiedTime;
      return t ? Date.parse(t) : undefined;
    },
  );
}

// ---------- drive_list_recent_files ----------

const RECENT_ORDER_KEYS = Object.keys(RECENT_ORDERS) as [RecentOrder, ...RecentOrder[]];

export const listRecentFilesInput = {
  account: readMultiAccountArg,
  orderBy: z
    .enum(RECENT_ORDER_KEYS)
    .optional()
    .describe(
      "recency (default): most recent of the file's date fields. lastModified: last modified by anyone. lastModifiedByMe: last modified by the user.",
    ),
  pageSize: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("Maximum number of files to return in total (across all targeted accounts). Default 10, max 100."),
  pageToken: pageTokenArg,
};
const ListRecentArgs = z.object(listRecentFilesInput);

export async function listRecentFilesHandler(deps: ToolDeps, args: z.infer<typeof ListRecentArgs>): Promise<DriveListOutput> {
  const pageSize = args.pageSize ?? 10;
  const orderBy = args.orderBy ?? "recency";
  return listAcrossAccounts(
    deps,
    args.account,
    pageSize,
    args.pageToken,
    (account, signal) =>
      listRecentFiles(deps.driveFor(account), account.email, { pageSize, pageToken: args.pageToken, orderBy }, signal),
    (f) => recentTime(f, orderBy),
  );
}

// ---------- drive_get_file_metadata / drive_read_file_content ----------

export const getFileMetadataInput = { account: readSingleAccountArg, fileId: fileIdArg };
const GetFileArgs = z.object(getFileMetadataInput);

export async function getFileMetadataHandler(deps: ToolDeps, args: z.infer<typeof GetFileArgs>) {
  const account = resolveSingle(deps, args.account);
  const file = await callOne(deps, account, (acc, signal) => getFileMetadata(deps.driveFor(acc), acc.email, args.fileId, signal));
  return { account: account.alias, file };
}

export const readFileContentInput = { account: readSingleAccountArg, fileId: fileIdArg };

export async function readFileContentHandler(deps: ToolDeps, args: z.infer<typeof GetFileArgs>) {
  const account = resolveSingle(deps, args.account);
  const content = await callOne(deps, account, (acc, signal) => readFileContent(deps.driveFor(acc), acc.email, args.fileId, signal));
  return { account: account.alias, ...content };
}

// ---------- 書き込み系 ----------

const contentArgs = {
  textContent: z.string().optional().describe("UTF-8 text content to upload. Do not combine with base64Content."),
  base64Content: z.string().optional().describe("Base64-encoded content for non-text data (max 5 MB). Do not combine with textContent."),
  contentMimeType: z
    .string()
    .optional()
    .describe("MIME type of the uploaded content (e.g. text/plain, text/csv, text/html). Required when content is provided."),
};

export const createFileInput = {
  account: writeAccountArg,
  title: z.string().min(1).describe("Required. The title of the file."),
  ...contentArgs,
  mimeType: z
    .string()
    .optional()
    .describe(
      "To create an empty Google file without content: application/vnd.google-apps.document / .spreadsheet / .presentation, " +
        "or application/vnd.google-apps.folder for a folder.",
    ),
  parentId: z.string().optional().describe("Folder id to create the file in. Defaults to My Drive root."),
  disableConversionToGoogleType: z
    .boolean()
    .optional()
    .describe("By default, uploaded text/CSV/Office content is converted to Google Docs/Sheets/Slides. Set true to keep the original type."),
};
const CreateFileArgs = z.object(createFileInput);

export async function createFileHandler(deps: ToolDeps, args: z.infer<typeof CreateFileArgs>) {
  const account = resolveWrite(deps, args.account, "drive");
  const file = await callOne(deps, account, (acc, signal) => createFile(deps.driveFor(acc), acc.email, args, signal));
  return { account: account.alias, file };
}

export const updateFileInput = {
  account: writeAccountArg,
  fileId: fileIdArg,
  title: z.string().optional().describe("New title. Must not be empty."),
  description: z.string().optional().describe("New description. An empty string clears it."),
  starred: z.boolean().optional().describe("Star or unstar the file."),
  parentId: z.string().optional().describe("Move the file into this folder (removes it from its current folders)."),
  ...contentArgs,
};
const UpdateFileArgs = z.object(updateFileInput);

export async function updateFileHandler(deps: ToolDeps, args: z.infer<typeof UpdateFileArgs>) {
  const account = resolveWrite(deps, args.account, "drive");
  const file = await callOne(deps, account, (acc, signal) => updateFile(deps.driveFor(acc), acc.email, args, signal));
  return { account: account.alias, file };
}

export const copyFileInput = {
  account: writeAccountArg,
  fileId: fileIdArg,
  title: z.string().optional().describe("Title of the copy. Defaults to 'Copy of <original title>'."),
  parentId: z.string().optional().describe("Folder id for the copy. Defaults to the original's folder."),
};
const CopyFileArgs = z.object(copyFileInput);

export async function copyFileHandler(deps: ToolDeps, args: z.infer<typeof CopyFileArgs>) {
  const account = resolveWrite(deps, args.account, "drive");
  const file = await callOne(deps, account, (acc, signal) => copyFile(deps.driveFor(acc), acc.email, args, signal));
  return { account: account.alias, file };
}

export const shareFileInput = {
  account: writeAccountArg,
  fileId: fileIdArg,
  role: z.enum(SHARE_ROLES).describe("Required. reader, commenter or writer."),
  emailAddress: z.string().optional().describe("Email of the user or group to share with. Exactly one of emailAddress or permissionId."),
  type: z.enum(["user", "group"]).optional().describe("Whether emailAddress is a user (default) or a group."),
  permissionId: z
    .string()
    .optional()
    .describe('Only "anyoneWithLink" is supported: anyone with the link can open the file. Requires allowPublicLink: true.'),
  allowPublicLink: z
    .boolean()
    .optional()
    .describe(
      "Must be true to share with anyone who has the link. This makes the file effectively public until the permission is removed; " +
        "only set it after the user explicitly asked for a public link.",
    ),
  sendNotificationEmail: z.boolean().optional().describe("Whether to email the recipient (user/group only). Google's default is true."),
  expirationTime: z.string().optional().describe("RFC 3339 time when the permission expires (user/group only, within one year)."),
};
const ShareFileArgs = z.object(shareFileInput);

export async function shareFileHandler(deps: ToolDeps, args: z.infer<typeof ShareFileArgs>) {
  const account = resolveWrite(deps, args.account, "drive");
  const permission = await callOne(deps, account, (acc, signal) => shareFile(deps.driveFor(acc), acc.email, args, signal));
  return { account: account.alias, fileId: args.fileId, permission };
}

export const trashFileInput = { account: writeAccountArg, fileId: fileIdArg };
const TrashFileArgs = z.object(trashFileInput);

export async function trashFileHandler(deps: ToolDeps, args: z.infer<typeof TrashFileArgs>) {
  const account = resolveWrite(deps, args.account, "drive");
  const file = await callOne(deps, account, (acc, signal) => trashFile(deps.driveFor(acc), acc.email, args.fileId, signal));
  return { account: account.alias, file };
}

// ---------- registration ----------

const LIST_ACCOUNTS_HINT = "Call list_accounts first to see aliases.";
const WRITE_HINT = "Requires a single account alias (no \"all\"/groups) with Drive write permission.";

export function registerDriveTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "drive_search_files",
    {
      title: "Search Google Drive files (multi-account)",
      description:
        `Searches Drive files in one or more connected accounts. ${LIST_ACCOUNTS_HINT} ` +
        'Pass account="all" or "group:<name>" to search several accounts at once; every file carries the "account" it belongs to, ' +
        'and failures in some accounts are reported in "errors" without failing the whole call. ' +
        "Use the same account with drive_read_file_content to read a file.",
      inputSchema: searchFilesInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => runTool("drive_search_files", () => searchFilesHandler(deps, args)),
  );

  server.registerTool(
    "drive_list_recent_files",
    {
      title: "List recent Google Drive files (multi-account)",
      description:
        `Lists recently used Drive files in one or more accounts (account="all" / "group:<name>" supported). ${LIST_ACCOUNTS_HINT} ` +
        'Results are merged across accounts and each file carries its "account".',
      inputSchema: listRecentFilesInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => runTool("drive_list_recent_files", () => listRecentFilesHandler(deps, args)),
  );

  server.registerTool(
    "drive_get_file_metadata",
    {
      title: "Get Google Drive file metadata",
      description: 'Returns metadata of one Drive file. Pass the "account" that came with the file in search results.',
      inputSchema: getFileMetadataInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => runTool("drive_get_file_metadata", () => getFileMetadataHandler(deps, args)),
  );

  server.registerTool(
    "drive_read_file_content",
    {
      title: "Read Google Drive file content",
      description:
        "Returns the text content of a Drive file: Google Docs and Slides as plain text, Google Sheets as CSV (first sheet only), " +
        "and text-like files as-is. Binary files (PDF, Office, images) are not converted; metadata and a link are returned instead. " +
        'Pass the "account" that came with the file in search results.',
      inputSchema: readFileContentInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => runTool("drive_read_file_content", () => readFileContentHandler(deps, args)),
  );

  server.registerTool(
    "drive_create_file",
    {
      title: "Create a Google Drive file",
      description:
        `Creates a file or folder in Drive. ${WRITE_HINT} ` +
        "Upload text with textContent + contentMimeType (converted to a Google type by default), " +
        "or create an empty Google Doc/Sheet/Slides/folder with mimeType.",
      inputSchema: createFileInput,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) => runTool("drive_create_file", () => createFileHandler(deps, args)),
  );

  server.registerTool(
    "drive_update_file",
    {
      title: "Update a Google Drive file",
      description:
        `Updates a Drive file's title, description, star, folder (move), or replaces its content. ${WRITE_HINT}`,
      inputSchema: updateFileInput,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args) => runTool("drive_update_file", () => updateFileHandler(deps, args)),
  );

  server.registerTool(
    "drive_copy_file",
    {
      title: "Copy a Google Drive file",
      description: `Copies a Drive file, optionally with a new title and folder. ${WRITE_HINT}`,
      inputSchema: copyFileInput,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) => runTool("drive_copy_file", () => copyFileHandler(deps, args)),
  );

  server.registerTool(
    "drive_share_file",
    {
      title: "Share a Google Drive file",
      description:
        `Grants a user or group access to a Drive file, or creates a public link. ${WRITE_HINT} ` +
        "Sharing with anyone who has the link makes the file public; it requires permissionId=\"anyoneWithLink\" and allowPublicLink=true, " +
        "and should only be done when the user explicitly asks for it.",
      inputSchema: shareFileInput,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args) => runTool("drive_share_file", () => shareFileHandler(deps, args)),
  );

  server.registerTool(
    "drive_trash_file",
    {
      title: "Move a Google Drive file to trash",
      description: `Moves a Drive file to the trash (not a permanent delete; it can be restored from Drive's trash). ${WRITE_HINT}`,
      inputSchema: trashFileInput,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args) => runTool("drive_trash_file", () => trashFileHandler(deps, args)),
  );
}
