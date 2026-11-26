import { Readable } from "node:stream";
import type { drive_v3 } from "googleapis";
import { UserFacingError } from "../../errors.js";
import { truncateText } from "./mime.js";

/** 本文として返す上限文字数(gmail.ts の MAX_BODY_CHARS と同じ考え方。Claude のコンテキストを圧迫しないため) */
export const MAX_CONTENT_CHARS = 50_000;
/** テキストとしてダウンロードする上限バイト数。これより大きいファイルは中身を取りに行かない */
const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;

export const GOOGLE_DOC = "application/vnd.google-apps.document";
export const GOOGLE_SHEET = "application/vnd.google-apps.spreadsheet";
export const GOOGLE_SLIDES = "application/vnd.google-apps.presentation";
export const GOOGLE_FOLDER = "application/vnd.google-apps.folder";
const GOOGLE_APPS_PREFIX = "application/vnd.google-apps.";

/** 一覧・メタデータで取得するフィールド。必要なものだけに絞り、レスポンスを小さくする */
const FILE_FIELDS = [
  "id",
  "name",
  "mimeType",
  "description",
  "createdTime",
  "modifiedTime",
  "modifiedByMeTime",
  "viewedByMeTime",
  "sharedWithMeTime",
  "size",
  "webViewLink",
  "parents",
  "owners(displayName,emailAddress)",
  "lastModifyingUser(displayName,emailAddress)",
  "starred",
  "trashed",
  "shared",
].join(",");
const LIST_FIELDS = `nextPageToken,files(${FILE_FIELDS})`;

export type DriveFile = {
  id: string;
  /** Claude 標準 Drive コネクタに合わせて name ではなく title と呼ぶ */
  title: string;
  mimeType: string;
  description?: string;
  createdTime?: string;
  modifiedTime?: string;
  modifiedByMeTime?: string;
  viewedByMeTime?: string;
  sharedWithMeTime?: string;
  size?: number;
  owners: string[];
  lastModifyingUser?: string;
  parentIds: string[];
  starred: boolean;
  trashed: boolean;
  shared: boolean;
  webViewLink?: string;
};

export type DriveFilePage = { files: DriveFile[]; nextPageToken?: string };

/**
 * webViewLink に authuser を付ける。複数アカウントでブラウザにログインしていると、
 * 付けない場合は「今アクティブなアカウント」で開かれ、権限エラーになりやすい。
 */
export function withAuthUser(link: string | null | undefined, email: string): string | undefined {
  if (!link) return undefined;
  try {
    const url = new URL(link);
    url.searchParams.set("authuser", email);
    return url.toString();
  } catch {
    return link;
  }
}

export function toDriveFile(f: drive_v3.Schema$File, email: string): DriveFile {
  const person = (p: drive_v3.Schema$User | undefined) =>
    p ? (p.emailAddress ? (p.displayName ? `${p.displayName} <${p.emailAddress}>` : p.emailAddress) : (p.displayName ?? undefined)) : undefined;
  const lastModifyingUser = person(f.lastModifyingUser);
  const webViewLink = withAuthUser(f.webViewLink, email);
  return {
    id: f.id ?? "",
    title: f.name ?? "",
    mimeType: f.mimeType ?? "",
    ...(f.description && { description: f.description }),
    ...(f.createdTime && { createdTime: f.createdTime }),
    ...(f.modifiedTime && { modifiedTime: f.modifiedTime }),
    ...(f.modifiedByMeTime && { modifiedByMeTime: f.modifiedByMeTime }),
    ...(f.viewedByMeTime && { viewedByMeTime: f.viewedByMeTime }),
    ...(f.sharedWithMeTime && { sharedWithMeTime: f.sharedWithMeTime }),
    ...(f.size !== undefined && f.size !== null && { size: Number(f.size) }),
    owners: (f.owners ?? []).map((o) => person(o)).filter((x): x is string => Boolean(x)),
    ...(lastModifyingUser && { lastModifyingUser }),
    parentIds: f.parents ?? [],
    starred: Boolean(f.starred),
    trashed: Boolean(f.trashed),
    shared: Boolean(f.shared),
    ...(webViewLink && { webViewLink }),
  };
}

// ---------- 検索クエリの変換 ----------

const QUOTED = /('(?:[^'\\]|\\.)*')/;

/**
 * Claude 標準 Drive コネクタのクエリ構文を、Drive API v3 の q 構文に寄せる。
 * - `title` → `name`(引用符の外だけ置き換える)
 * - `parentId = 'X'` → `'X' in parents`
 * - `owner = 'X'` → `'X' in owners`
 * Drive API の構文(name contains ... など)はそのまま通る。
 * 標準コネクタ独自の項目(ancestors, visibility, followUp など)は Drive API に無いので、API がエラーを返す。
 *
 * ゴミ箱のファイルは、クエリで trashed に触れていなければ除外する(標準コネクタの既定と同じ)。
 */
export function translateQuery(query: string | undefined): string {
  let q = (query ?? "").trim();
  if (q) {
    q = q
      .split(QUOTED)
      .map((seg, i) => (i % 2 === 1 ? seg : seg.replace(/\btitle\b(?=\s*(?:contains|=|!=))/g, "name")))
      .join("");
    q = q.replace(/\bparentId\s*(=|!=)\s*('(?:[^'\\]|\\.)*')/g, (_, op: string, v: string) =>
      op === "=" ? `${v} in parents` : `not ${v} in parents`,
    );
    q = q.replace(/\bowner\s*(=|!=)\s*('(?:[^'\\]|\\.)*')/g, (_, op: string, v: string) =>
      op === "=" ? `${v} in owners` : `not ${v} in owners`,
    );
  }
  const mentionsTrashed = q
    .split(QUOTED)
    .some((seg, i) => i % 2 === 0 && /\btrashed\b/.test(seg));
  if (mentionsTrashed) return q;
  return q ? `(${q}) and trashed = false` : "trashed = false";
}

// ---------- 読み取り ----------

export type SearchFilesParams = {
  query?: string | undefined;
  pageSize: number;
  pageToken?: string | undefined;
  orderBy?: string | undefined;
};

export async function searchFiles(
  drive: drive_v3.Drive,
  email: string,
  params: SearchFilesParams,
  signal?: AbortSignal,
): Promise<DriveFilePage> {
  const q = translateQuery(params.query);
  // Drive API は fullText 検索と orderBy を同時に使えない(400 になる)ので、その場合は並び順を指定しない
  const orderBy = params.orderBy && !/\bfullText\b/.test(q) ? params.orderBy : undefined;
  const res = await drive.files.list(
    {
      q,
      pageSize: params.pageSize,
      pageToken: params.pageToken,
      orderBy,
      fields: LIST_FIELDS,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    },
    { signal },
  );
  const nextPageToken = res.data.nextPageToken ?? undefined;
  return { files: (res.data.files ?? []).map((f) => toDriveFile(f, email)), ...(nextPageToken && { nextPageToken }) };
}

/** list_recent_files の orderBy(標準コネクタの値)→ Drive API の orderBy */
export const RECENT_ORDERS = {
  recency: "recency desc",
  lastModified: "modifiedTime desc",
  lastModifiedByMe: "modifiedByMeTime desc",
} as const;
export type RecentOrder = keyof typeof RECENT_ORDERS;

export async function listRecentFiles(
  drive: drive_v3.Drive,
  email: string,
  params: { pageSize: number; pageToken?: string | undefined; orderBy: RecentOrder },
  signal?: AbortSignal,
): Promise<DriveFilePage> {
  const res = await drive.files.list(
    {
      q: "trashed = false",
      pageSize: params.pageSize,
      pageToken: params.pageToken,
      orderBy: RECENT_ORDERS[params.orderBy],
      fields: LIST_FIELDS,
    },
    { signal },
  );
  const nextPageToken = res.data.nextPageToken ?? undefined;
  return { files: (res.data.files ?? []).map((f) => toDriveFile(f, email)), ...(nextPageToken && { nextPageToken }) };
}

/** 複数アカウントの結果を並べるときの時刻。orderBy ごとに、Drive が並べたのと同じ基準を使う */
export function recentTime(file: DriveFile, order: RecentOrder): number | undefined {
  const parse = (s: string | undefined) => (s ? Date.parse(s) : undefined);
  if (order === "lastModified") return parse(file.modifiedTime);
  if (order === "lastModifiedByMe") return parse(file.modifiedByMeTime);
  // recency: ファイルの日時フィールドのうち最も新しいもの
  const times = [file.modifiedTime, file.modifiedByMeTime, file.viewedByMeTime, file.sharedWithMeTime, file.createdTime]
    .map(parse)
    .filter((t): t is number => t !== undefined && Number.isFinite(t));
  return times.length ? Math.max(...times) : undefined;
}

export async function getFileMetadata(
  drive: drive_v3.Drive,
  email: string,
  fileId: string,
  signal?: AbortSignal,
): Promise<DriveFile> {
  const res = await drive.files.get({ fileId, fields: FILE_FIELDS, supportsAllDrives: true }, { signal });
  return toDriveFile(res.data, email);
}

/** Google 形式のファイルをどの形式でテキストに書き出すか */
const EXPORT_AS: Record<string, string> = {
  [GOOGLE_DOC]: "text/plain",
  // CSV では最初のシートしか書き出せない(Drive API の仕様)
  [GOOGLE_SHEET]: "text/csv",
  [GOOGLE_SLIDES]: "text/plain",
};

const TEXT_LIKE_APPLICATION_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/x-javascript",
  "application/sql",
  "application/x-sh",
  "application/x-yaml",
  "application/yaml",
  "application/toml",
  "application/x-ndjson",
]);

export function isTextLike(mimeType: string): boolean {
  return (
    mimeType.startsWith("text/") ||
    TEXT_LIKE_APPLICATION_TYPES.has(mimeType) ||
    mimeType.endsWith("+json") ||
    mimeType.endsWith("+xml")
  );
}

export type FileContent = {
  file: DriveFile;
  /** 中身をどう取得したか。export: Google 形式から書き出し / download: そのまま取得 / none: 取得していない */
  source: "export" | "download" | "none";
  exportMimeType?: string;
  content?: string;
  /** content が無い理由など */
  note?: string;
};

export async function readFileContent(
  drive: drive_v3.Drive,
  email: string,
  fileId: string,
  signal?: AbortSignal,
): Promise<FileContent> {
  const file = await getFileMetadata(drive, email, fileId, signal);
  const exportMimeType = EXPORT_AS[file.mimeType];

  if (exportMimeType) {
    const res = await drive.files.export({ fileId, mimeType: exportMimeType }, { signal, responseType: "arraybuffer" });
    const note = file.mimeType === GOOGLE_SHEET ? "Only the first sheet is included (CSV export)." : undefined;
    return {
      file,
      source: "export",
      exportMimeType,
      content: truncateText(bytesToText(res.data), MAX_CONTENT_CHARS),
      ...(note && { note }),
    };
  }

  if (file.mimeType === GOOGLE_FOLDER) {
    return { file, source: "none", note: "This is a folder. Use drive_search_files with \"parentId = '<id>'\" to list its contents." };
  }
  if (file.mimeType.startsWith(GOOGLE_APPS_PREFIX)) {
    return { file, source: "none", note: `Reading ${file.mimeType} as text is not supported. Open it via webViewLink.` };
  }
  if (!isTextLike(file.mimeType)) {
    // PDF・Office・画像などのバイナリは、巨大な base64 を返すより、開き方を伝えるほうが役に立つ
    return {
      file,
      source: "none",
      note: `Binary file (${file.mimeType}); its content cannot be returned as text. Open it via webViewLink.`,
    };
  }
  if (file.size !== undefined && file.size > MAX_DOWNLOAD_BYTES) {
    return { file, source: "none", note: `File is too large to read as text (${file.size} bytes).` };
  }

  const res = await drive.files.get(
    { fileId, alt: "media", supportsAllDrives: true },
    { signal, responseType: "arraybuffer" },
  );
  return { file, source: "download", content: truncateText(bytesToText(res.data), MAX_CONTENT_CHARS) };
}

function bytesToText(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder("utf-8").decode(data);
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder("utf-8").decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  return JSON.stringify(data ?? "");
}

// ---------- 書き込み ----------

/** アップロードした内容を、どの Google 形式に変換するか(標準コネクタと同じく、既定で変換する) */
const CONVERT_TO: Record<string, string> = {
  "text/plain": GOOGLE_DOC,
  "text/html": GOOGLE_DOC,
  "text/markdown": GOOGLE_DOC,
  "application/rtf": GOOGLE_DOC,
  "application/msword": GOOGLE_DOC,
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": GOOGLE_DOC,
  "application/vnd.oasis.opendocument.text": GOOGLE_DOC,
  "text/csv": GOOGLE_SHEET,
  "text/tab-separated-values": GOOGLE_SHEET,
  "application/vnd.ms-excel": GOOGLE_SHEET,
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": GOOGLE_SHEET,
  "application/vnd.oasis.opendocument.spreadsheet": GOOGLE_SHEET,
  "application/vnd.ms-powerpoint": GOOGLE_SLIDES,
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": GOOGLE_SLIDES,
  "application/vnd.oasis.opendocument.presentation": GOOGLE_SLIDES,
};

export type UploadContent = {
  textContent?: string | undefined;
  base64Content?: string | undefined;
  contentMimeType?: string | undefined;
};

/** 本文の上限(base64 を Claude に打たせるのは現実的でないので、大きなファイルのアップロードは想定しない) */
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

function toMedia(c: UploadContent): { mimeType: string; body: string | Readable } | undefined {
  if (c.textContent !== undefined && c.base64Content !== undefined) {
    throw new UserFacingError("Set only one of textContent and base64Content.");
  }
  if (c.textContent === undefined && c.base64Content === undefined) return undefined;
  if (!c.contentMimeType) throw new UserFacingError("contentMimeType is required when content is provided.");
  if (c.textContent !== undefined) {
    if (Buffer.byteLength(c.textContent, "utf8") > MAX_UPLOAD_BYTES) throw new UserFacingError("Content is too large (max 5 MB).");
    return { mimeType: c.contentMimeType, body: c.textContent };
  }
  const buf = Buffer.from(c.base64Content!, "base64");
  if (buf.length > MAX_UPLOAD_BYTES) throw new UserFacingError("Content is too large (max 5 MB).");
  return { mimeType: c.contentMimeType, body: Readable.from(buf) };
}

export type CreateFileParams = UploadContent & {
  title: string;
  /** 内容なしで作るときの種類(Google ドキュメント・スプレッドシート・スライド・フォルダ) */
  mimeType?: string | undefined;
  parentId?: string | undefined;
  disableConversionToGoogleType?: boolean | undefined;
};

export async function createFile(
  drive: drive_v3.Drive,
  email: string,
  params: CreateFileParams,
  signal?: AbortSignal,
): Promise<DriveFile> {
  const media = toMedia(params);
  let targetMimeType: string | undefined;
  if (media) {
    targetMimeType = params.disableConversionToGoogleType ? undefined : CONVERT_TO[media.mimeType];
  } else {
    if (!params.mimeType || !params.mimeType.startsWith(GOOGLE_APPS_PREFIX)) {
      throw new UserFacingError(
        "Provide content (textContent or base64Content with contentMimeType), or a Google type in mimeType " +
          "(document, spreadsheet, presentation or folder) to create an empty file.",
      );
    }
    targetMimeType = params.mimeType;
  }

  const res = await drive.files.create(
    {
      requestBody: {
        name: params.title,
        ...(targetMimeType && { mimeType: targetMimeType }),
        ...(params.parentId && { parents: [params.parentId] }),
      },
      ...(media && { media }),
      fields: FILE_FIELDS,
      supportsAllDrives: true,
    },
    { signal },
  );
  return toDriveFile(res.data, email);
}

export type UpdateFileParams = UploadContent & {
  fileId: string;
  title?: string | undefined;
  description?: string | undefined;
  starred?: boolean | undefined;
  /** 移動先のフォルダ。現在の親フォルダはすべて外す */
  parentId?: string | undefined;
};

export async function updateFile(
  drive: drive_v3.Drive,
  email: string,
  params: UpdateFileParams,
  signal?: AbortSignal,
): Promise<DriveFile> {
  const media = toMedia(params);
  const requestBody: drive_v3.Schema$File = {
    ...(params.title !== undefined && { name: params.title }),
    ...(params.description !== undefined && { description: params.description }),
    ...(params.starred !== undefined && { starred: params.starred }),
  };
  if (params.title === "") throw new UserFacingError("title must not be empty.");

  let removeParents: string | undefined;
  if (params.parentId) {
    const current = await drive.files.get({ fileId: params.fileId, fields: "parents", supportsAllDrives: true }, { signal });
    removeParents = (current.data.parents ?? []).filter((p) => p !== params.parentId).join(",") || undefined;
  }
  if (!media && Object.keys(requestBody).length === 0 && !params.parentId) {
    throw new UserFacingError("Nothing to update. Pass at least one of title, description, starred, parentId or content.");
  }

  const res = await drive.files.update(
    {
      fileId: params.fileId,
      requestBody,
      ...(media && { media }),
      ...(params.parentId && { addParents: params.parentId }),
      ...(removeParents && { removeParents }),
      fields: FILE_FIELDS,
      supportsAllDrives: true,
    },
    { signal },
  );
  return toDriveFile(res.data, email);
}

export async function copyFile(
  drive: drive_v3.Drive,
  email: string,
  params: { fileId: string; title?: string | undefined; parentId?: string | undefined },
  signal?: AbortSignal,
): Promise<DriveFile> {
  const res = await drive.files.copy(
    {
      fileId: params.fileId,
      requestBody: {
        ...(params.title && { name: params.title }),
        ...(params.parentId && { parents: [params.parentId] }),
      },
      fields: FILE_FIELDS,
      supportsAllDrives: true,
    },
    { signal },
  );
  return toDriveFile(res.data, email);
}

export const SHARE_ROLES = ["reader", "commenter", "writer"] as const;
export type ShareRole = (typeof SHARE_ROLES)[number];

export type ShareFileParams = {
  fileId: string;
  role: ShareRole;
  emailAddress?: string | undefined;
  /** emailAddress の種類。既定は user */
  type?: "user" | "group" | undefined;
  /** "anyoneWithLink" のみ対応(リンクを知っている全員に公開) */
  permissionId?: string | undefined;
  /** permissionId: "anyoneWithLink" を使うときに true が必要 */
  allowPublicLink?: boolean | undefined;
  sendNotificationEmail?: boolean | undefined;
  expirationTime?: string | undefined;
};

export type ShareResult = {
  permissionId: string;
  role: string;
  type: string;
  emailAddress?: string;
  shareableLink?: string;
};

export async function shareFile(
  drive: drive_v3.Drive,
  email: string,
  params: ShareFileParams,
  signal?: AbortSignal,
): Promise<ShareResult> {
  const targets = [params.emailAddress, params.permissionId].filter(Boolean);
  if (targets.length !== 1) throw new UserFacingError("Provide exactly one of emailAddress or permissionId.");

  let requestBody: drive_v3.Schema$Permission;
  if (params.permissionId) {
    if (params.permissionId !== "anyoneWithLink") {
      throw new UserFacingError('Only permissionId "anyoneWithLink" is supported.');
    }
    // 公開リンクは取り消すまで誰でも開けるので、明示の同意がない限り作らない
    if (!params.allowPublicLink) {
      throw new UserFacingError(
        'Sharing with anyone who has the link makes the file public. Confirm with the user, then pass allowPublicLink: true.',
      );
    }
    if (params.expirationTime) throw new UserFacingError("expirationTime cannot be set on link sharing.");
    requestBody = { type: "anyone", role: params.role, allowFileDiscovery: false };
  } else {
    requestBody = {
      type: params.type ?? "user",
      role: params.role,
      emailAddress: params.emailAddress!,
      ...(params.expirationTime && { expirationTime: params.expirationTime }),
    };
  }

  const res = await drive.permissions.create(
    {
      fileId: params.fileId,
      requestBody,
      // メール通知は type が user / group のときだけ指定できる
      ...(params.emailAddress && params.sendNotificationEmail !== undefined && { sendNotificationEmail: params.sendNotificationEmail }),
      fields: "id,role,type,emailAddress",
      supportsAllDrives: true,
    },
    { signal },
  );

  let shareableLink: string | undefined;
  if (params.permissionId) {
    const meta = await drive.files.get({ fileId: params.fileId, fields: "webViewLink", supportsAllDrives: true }, { signal });
    shareableLink = meta.data.webViewLink ?? undefined;
  }
  return {
    permissionId: res.data.id ?? "",
    role: res.data.role ?? params.role,
    type: res.data.type ?? requestBody.type ?? "",
    ...(res.data.emailAddress && { emailAddress: res.data.emailAddress }),
    ...(shareableLink && { shareableLink }),
  };
}

/** ゴミ箱に移すだけ(完全削除はしない)。Drive では 30 日間は元に戻せる */
export async function trashFile(
  drive: drive_v3.Drive,
  email: string,
  fileId: string,
  signal?: AbortSignal,
): Promise<DriveFile> {
  const res = await drive.files.update(
    { fileId, requestBody: { trashed: true }, fields: FILE_FIELDS, supportsAllDrives: true },
    { signal },
  );
  return toDriveFile(res.data, email);
}
