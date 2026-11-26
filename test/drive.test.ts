import { describe, expect, it, vi } from "vitest";
import type { drive_v3 } from "googleapis";
import {
  copyFileHandler,
  createFileHandler,
  getFileMetadataHandler,
  listRecentFilesHandler,
  readFileContentHandler,
  searchFilesHandler,
  shareFileHandler,
  trashFileHandler,
  updateFileHandler,
} from "../src/tools/drive.js";
import { GOOGLE_DOC, GOOGLE_SHEET, translateQuery, withAuthUser } from "../src/providers/google/drive.js";
import { defaultSettings, googleError, makeAccount, makeDeps } from "./helpers.js";

type FileInit = Partial<drive_v3.Schema$File> & { id: string };

/** files: 返すファイル一覧。content: fileId → ダウンロード/エクスポート時の中身 */
function fakeDrive(files: FileInit[] = [], opts: { nextPageToken?: string; content?: Record<string, string> } = {}) {
  const byId = new Map(files.map((f) => [f.id, f]));
  const full = (f: FileInit): drive_v3.Schema$File => ({
    name: `name-${f.id}`,
    mimeType: "text/plain",
    webViewLink: `https://drive.google.com/file/d/${f.id}/view`,
    ...f,
  });
  return {
    files: {
      list: vi.fn(async (params: drive_v3.Params$Resource$Files$List) => ({
        data: {
          files: files.slice(0, params.pageSize ?? 100).map(full),
          ...(opts.nextPageToken && { nextPageToken: opts.nextPageToken }),
        },
      })),
      get: vi.fn(async (params: drive_v3.Params$Resource$Files$Get) => {
        const f = byId.get(params.fileId!);
        if (!f) throw googleError(404, { error: { code: 404, message: "File not found", errors: [{ reason: "notFound" }] } }, "File not found");
        if (params.alt === "media") return { data: Buffer.from(opts.content?.[f.id] ?? "") };
        return { data: full(f) };
      }),
      export: vi.fn(async (params: drive_v3.Params$Resource$Files$Export) => ({
        data: new TextEncoder().encode(`${params.mimeType}:${opts.content?.[params.fileId!] ?? ""}`).buffer,
      })),
      create: vi.fn(async (params: drive_v3.Params$Resource$Files$Create) => ({
        data: full({ id: "new", name: params.requestBody?.name ?? "", mimeType: params.requestBody?.mimeType ?? "text/plain" }),
      })),
      update: vi.fn(async (params: drive_v3.Params$Resource$Files$Update) => ({
        data: full({ id: params.fileId!, ...(params.requestBody as object) }),
      })),
      copy: vi.fn(async (params: drive_v3.Params$Resource$Files$Copy) => ({
        data: full({ id: "copy", name: params.requestBody?.name ?? "Copy" }),
      })),
    },
    permissions: {
      create: vi.fn(async (params: drive_v3.Params$Resource$Permissions$Create) => ({
        data: { id: "perm1", ...params.requestBody },
      })),
    },
  };
}

const writable = (alias: string, overrides = {}) =>
  makeAccount(alias, { permissions: { gmail: "write", drive: "write", calendar: "write" }, ...overrides });

describe("drive_search_files", () => {
  it("merges accounts by modifiedTime, tags account, keeps authuser in links", async () => {
    const deps = makeDeps([makeAccount("work"), makeAccount("personal")], {}, defaultSettings(), {
      drive: {
        work: fakeDrive([
          { id: "w1", modifiedTime: "2026-11-20T00:00:00Z" },
          { id: "w2", modifiedTime: "2026-11-01T00:00:00Z" },
        ]),
        personal: fakeDrive([{ id: "p1", modifiedTime: "2026-11-10T00:00:00Z" }]),
      },
    });
    const res = await searchFilesHandler(deps, { account: "all", query: "title contains 'x'" });
    expect(res.results.map((r) => [r.account, r.id])).toEqual([
      ["work", "w1"],
      ["personal", "p1"],
      ["work", "w2"],
    ]);
    expect(res.results[0]?.title).toBe("name-w1");
    expect(res.results[0]?.webViewLink).toContain("authuser=work%40example.com");
    expect(res.errors).toEqual([]);
  });

  it("returns partial results and classified errors", async () => {
    const broken = {
      files: {
        list: vi.fn(async () => {
          throw googleError(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
        }),
      },
    };
    const deps = makeDeps([makeAccount("work"), makeAccount("lab")], {}, defaultSettings(), {
      drive: { work: fakeDrive([{ id: "w1" }]), lab: broken },
    });
    const res = await searchFilesHandler(deps, { account: "all" });
    expect(res.results.map((r) => r.account)).toEqual(["work"]);
    expect(res.errors).toEqual([{ account: "lab", reason: "token_expired", message: expect.stringContaining("reauth") }]);
    expect(deps.statusChanges).toEqual([["lab", "expired"]]);
  });

  it("caps the total at pageSize and reports truncation/page tokens", async () => {
    const deps = makeDeps([makeAccount("a"), makeAccount("b")], {}, defaultSettings(), {
      drive: {
        a: fakeDrive([{ id: "a1", modifiedTime: "2026-11-01T00:00:00Z" }], { nextPageToken: "next-a" }),
        b: fakeDrive([
          { id: "b1", modifiedTime: "2026-11-03T00:00:00Z" },
          { id: "b2", modifiedTime: "2026-11-02T00:00:00Z" },
        ]),
      },
    });
    const res = await searchFilesHandler(deps, { account: "all", pageSize: 2 });
    expect(res.results.map((r) => r.id)).toEqual(["b1", "b2"]);
    expect(res.truncated).toBe(true);
    expect(res.nextPageTokens).toEqual({ a: "next-a" });
    await expect(searchFilesHandler(deps, { account: "all", pageToken: "x" })).rejects.toThrow(/single account/);
  });

  it("translates the query and drops orderBy for fullText", async () => {
    const drive = fakeDrive();
    const deps = makeDeps([makeAccount("a")], {}, defaultSettings(), { drive: { a: drive } });
    await searchFilesHandler(deps, { account: "a", query: "fullText contains 'title = x'", orderBy: "modifiedTime desc" });
    expect(drive.files.list).toHaveBeenCalledWith(
      expect.objectContaining({ q: "(fullText contains 'title = x') and trashed = false", orderBy: undefined }),
      expect.anything(),
    );
  });
});

describe("translateQuery", () => {
  it("maps connector aliases outside quotes only", () => {
    expect(translateQuery("title contains 'a' and parentId = 'P1' and owner != 'me'")).toBe(
      "(name contains 'a' and 'P1' in parents and not 'me' in owners) and trashed = false",
    );
    expect(translateQuery("name contains 'trashed stuff'")).toBe("(name contains 'trashed stuff') and trashed = false");
    expect(translateQuery("trashed = true")).toBe("trashed = true");
    expect(translateQuery(undefined)).toBe("trashed = false");
  });

  it("adds authuser to links", () => {
    expect(withAuthUser("https://docs.google.com/document/d/x/edit?usp=drivesdk", "a@b.c")).toBe(
      "https://docs.google.com/document/d/x/edit?usp=drivesdk&authuser=a%40b.c",
    );
  });
});

describe("drive_list_recent_files", () => {
  it("maps orderBy and merges by the matching timestamp", async () => {
    const a = fakeDrive([{ id: "a1", modifiedByMeTime: "2026-11-01T00:00:00Z", modifiedTime: "2026-11-30T00:00:00Z" }]);
    const b = fakeDrive([{ id: "b1", modifiedByMeTime: "2026-11-05T00:00:00Z" }]);
    const deps = makeDeps([makeAccount("a"), makeAccount("b")], {}, defaultSettings(), { drive: { a, b } });
    const res = await listRecentFilesHandler(deps, { account: "all", orderBy: "lastModifiedByMe" });
    expect(res.results.map((r) => r.id)).toEqual(["b1", "a1"]);
    expect(a.files.list).toHaveBeenCalledWith(expect.objectContaining({ orderBy: "modifiedByMeTime desc", pageSize: 10 }), expect.anything());

    const recency = await listRecentFilesHandler(deps, { account: "all" });
    expect(recency.results.map((r) => r.id)).toEqual(["a1", "b1"]); // a1 の modifiedTime が最も新しい
  });
});

describe("drive_get_file_metadata / drive_read_file_content", () => {
  const files: FileInit[] = [
    { id: "doc", mimeType: GOOGLE_DOC },
    { id: "sheet", mimeType: GOOGLE_SHEET },
    { id: "txt", mimeType: "text/markdown", size: "5" },
    { id: "pdf", mimeType: "application/pdf" },
    { id: "folder", mimeType: "application/vnd.google-apps.folder" },
    { id: "form", mimeType: "application/vnd.google-apps.form" },
  ];
  const content = { doc: "hello doc", sheet: "a,b", txt: "# hi" };
  const deps = () => makeDeps([makeAccount("a")], {}, defaultSettings(), { drive: { a: fakeDrive(files, { content }) } });

  it("exports Google files by type", async () => {
    const doc = await readFileContentHandler(deps(), { account: "a", fileId: "doc" });
    expect(doc).toMatchObject({ account: "a", source: "export", exportMimeType: "text/plain", content: "text/plain:hello doc" });
    const sheet = await readFileContentHandler(deps(), { account: "a", fileId: "sheet" });
    expect(sheet).toMatchObject({ source: "export", exportMimeType: "text/csv", content: "text/csv:a,b" });
    expect(sheet.note).toMatch(/first sheet/);
  });

  it("downloads text files and refuses binaries/folders without fetching content", async () => {
    const d = deps();
    expect(await readFileContentHandler(d, { account: "a", fileId: "txt" })).toMatchObject({ source: "download", content: "# hi" });
    const pdf = await readFileContentHandler(d, { account: "a", fileId: "pdf" });
    expect(pdf).toMatchObject({ source: "none" });
    expect(pdf.note).toMatch(/Binary/);
    expect((await readFileContentHandler(d, { account: "a", fileId: "folder" })).note).toMatch(/folder/);
    expect((await readFileContentHandler(d, { account: "a", fileId: "form" })).note).toMatch(/not supported/);
  });

  it("reports not-found with the account alias and rejects 'all'", async () => {
    await expect(getFileMetadataHandler(deps(), { account: "a", fileId: "missing" })).rejects.toThrow(/\[a\] api_error: File not found/);
    await expect(getFileMetadataHandler(deps(), { account: "all", fileId: "doc" })).rejects.toThrow(/one account/);
  });
});

describe("drive write tools", () => {
  it("refuses read-only accounts, 'all' and groups", async () => {
    const deps = makeDeps([makeAccount("ro", { groups: ["g"] }), writable("rw", { groups: ["g"] })], {}, defaultSettings(), {
      drive: { ro: fakeDrive(), rw: fakeDrive() },
    });
    await expect(trashFileHandler(deps, { account: "ro", fileId: "x" })).rejects.toThrow(/read-only for drive/);
    await expect(trashFileHandler(deps, { account: "all", fileId: "x" })).rejects.toThrow(/single account/);
    await expect(createFileHandler(deps, { account: "group:g", title: "t", textContent: "x", contentMimeType: "text/plain" })).rejects.toThrow(
      /single account/,
    );
  });

  it("creates files with conversion by default and without when disabled", async () => {
    const drive = fakeDrive();
    const deps = makeDeps([writable("rw")], {}, defaultSettings(), { drive: { rw: drive } });
    await createFileHandler(deps, { account: "rw", title: "notes", textContent: "hello", contentMimeType: "text/plain", parentId: "P" });
    expect(drive.files.create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        requestBody: { name: "notes", mimeType: GOOGLE_DOC, parents: ["P"] },
        media: { mimeType: "text/plain", body: "hello" },
      }),
      expect.anything(),
    );
    await createFileHandler(deps, {
      account: "rw",
      title: "raw.csv",
      textContent: "a,b",
      contentMimeType: "text/csv",
      disableConversionToGoogleType: true,
    });
    expect(drive.files.create).toHaveBeenLastCalledWith(expect.objectContaining({ requestBody: { name: "raw.csv" } }), expect.anything());
    await expect(createFileHandler(deps, { account: "rw", title: "x" })).rejects.toThrow(/Provide content/);
    await expect(createFileHandler(deps, { account: "rw", title: "x", textContent: "a" })).rejects.toThrow(/contentMimeType/);
  });

  it("moves files by replacing parents", async () => {
    const drive = fakeDrive([{ id: "f", parents: ["OLD"] }]);
    const deps = makeDeps([writable("rw")], {}, defaultSettings(), { drive: { rw: drive } });
    const res = await updateFileHandler(deps, { account: "rw", fileId: "f", parentId: "NEW", title: "renamed" });
    expect(res.account).toBe("rw");
    expect(drive.files.update).toHaveBeenCalledWith(
      expect.objectContaining({ fileId: "f", addParents: "NEW", removeParents: "OLD", requestBody: { name: "renamed" } }),
      expect.anything(),
    );
    await expect(updateFileHandler(deps, { account: "rw", fileId: "f" })).rejects.toThrow(/Nothing to update/);
  });

  it("copies and trashes", async () => {
    const drive = fakeDrive();
    const deps = makeDeps([writable("rw")], {}, defaultSettings(), { drive: { rw: drive } });
    expect((await copyFileHandler(deps, { account: "rw", fileId: "f", title: "c" })).file.title).toBe("c");
    expect((await trashFileHandler(deps, { account: "rw", fileId: "f" })).file.trashed).toBe(true);
  });

  it("shares with users, and requires explicit consent for public links", async () => {
    const drive = fakeDrive([{ id: "f" }]);
    const deps = makeDeps([writable("rw")], {}, defaultSettings(), { drive: { rw: drive } });
    const res = await shareFileHandler(deps, { account: "rw", fileId: "f", role: "reader", emailAddress: "x@example.com", sendNotificationEmail: false });
    expect(res.permission).toMatchObject({ permissionId: "perm1", type: "user", emailAddress: "x@example.com" });
    expect(drive.permissions.create).toHaveBeenLastCalledWith(expect.objectContaining({ sendNotificationEmail: false }), expect.anything());

    await expect(shareFileHandler(deps, { account: "rw", fileId: "f", role: "reader", permissionId: "anyoneWithLink" })).rejects.toThrow(
      /allowPublicLink/,
    );
    const pub = await shareFileHandler(deps, { account: "rw", fileId: "f", role: "reader", permissionId: "anyoneWithLink", allowPublicLink: true });
    expect(pub.permission).toMatchObject({ type: "anyone", shareableLink: expect.stringContaining("/file/d/f") });
    await expect(shareFileHandler(deps, { account: "rw", fileId: "f", role: "reader" })).rejects.toThrow(/exactly one/);
  });
});
