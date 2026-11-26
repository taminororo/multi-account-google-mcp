import { describe, expect, it, vi } from "vitest";
import type { gmail_v1 } from "googleapis";
import { assertPlainEmails, buildMimeMessage, encodeHeaderWord, prefixSubject } from "../src/providers/google/compose.js";
import { replyRecipients } from "../src/providers/google/gmailWrite.js";
import {
  createDraftHandler,
  createLabelHandler,
  forwardHandler,
  labelThreadHandler,
  replyHandler,
  sendMessageHandler,
  threadActionHandler,
  updateDraftHandler,
} from "../src/tools/gmailWrite.js";
import { downloadAttachmentHandler } from "../src/tools/gmail.js";
import { b64url, makeAccount, makeDeps } from "./helpers.js";

const writer = makeAccount("work", { permissions: { gmail: "write", drive: "write", calendar: "write" } });
const reader = makeAccount("univ"); // makeAccount の既定は read のみ

/** 送信された raw メッセージを文字列に戻す */
const decodeRaw = (raw: string) => Buffer.from(raw, "base64url").toString("utf8");

/** MIME の base64 パートを全部デコードして連結する(本文の中身を確かめるため) */
function decodedParts(mime: string): string {
  const out: string[] = [];
  const re = /Content-Transfer-Encoding: base64\r\n(?:[^\r\n]+\r\n)*\r\n([A-Za-z0-9+/=\r\n]+?)(?:\r\n--|\r\n$)/g;
  for (const m of mime.matchAll(re)) out.push(Buffer.from(m[1]!.replace(/\r\n/g, ""), "base64").toString("utf8"));
  return out.join("\n----\n");
}

function original(overrides: Partial<gmail_v1.Schema$Message> = {}, headers: Record<string, string> = {}): gmail_v1.Schema$Message {
  return {
    id: "orig1",
    threadId: "thr1",
    payload: {
      mimeType: "multipart/mixed",
      headers: Object.entries({
        From: "Alice <alice@example.com>",
        To: "work@example.com, bob@example.com",
        Cc: "carol@example.com",
        Subject: "会議の件",
        Date: "Mon, 23 Nov 2026 10:00:00 +0900",
        "Message-ID": "<abc@mail.example.com>",
        ...headers,
      }).map(([name, value]) => ({ name, value })),
      parts: [
        { mimeType: "text/plain", body: { data: b64url("元の本文") } },
        { mimeType: "application/pdf", filename: "資料.pdf", body: { attachmentId: "att1", size: 3 } },
      ],
    },
    ...overrides,
  };
}

function fakeGmail(extra: Record<string, unknown> = {}) {
  return {
    users: {
      messages: {
        get: vi.fn(async () => ({ data: original() })),
        send: vi.fn(async (p: { requestBody: { raw: string; threadId?: string } }) => ({
          data: { id: "sent1", threadId: p.requestBody.threadId ?? "new", labelIds: ["SENT"] },
        })),
        attachments: { get: vi.fn(async () => ({ data: { data: b64url("PDF"), size: 3 } })) },
      },
      drafts: {
        create: vi.fn(async (_p: { requestBody: { message: { raw: string; threadId?: string } } }) => ({ data: { id: "d1", message: { id: "dm1", threadId: "thr1" } } })),
        get: vi.fn(),
        update: vi.fn(async (_p: { requestBody: { message: { raw: string } } }) => ({ data: { id: "d1", message: { id: "dm2", threadId: "thr1" } } })),
        send: vi.fn(async () => ({ data: { id: "sent2", threadId: "thr9", labelIds: ["SENT"] } })),
      },
      threads: {
        modify: vi.fn(async (p: { id: string; requestBody: { addLabelIds: string[] } }) => ({
          data: { id: p.id, messages: [{ labelIds: p.requestBody.addLabelIds }] },
        })),
        trash: vi.fn(async (p: { id: string }) => ({ data: { id: p.id } })),
        untrash: vi.fn(async (p: { id: string }) => ({ data: { id: p.id } })),
      },
      labels: {
        list: vi.fn(async () => ({ data: { labels: [{ id: "L1", name: "Projects" }] } })),
        create: vi.fn(async (p: { requestBody: { name: string } }) => ({ data: { id: `id-${p.requestBody.name}`, name: p.requestBody.name } })),
      },
      settings: {
        sendAs: { list: vi.fn(async () => ({ data: { sendAs: [{ isDefault: true, signature: "<b>Taro</b>" }] } })) },
      },
      ...extra,
    },
  };
}

describe("compose", () => {
  it("encodes non-ASCII headers and keeps each encoded-word short", () => {
    const encoded = encodeHeaderWord("とても長い日本語の件名です。".repeat(5));
    for (const word of encoded.split("\r\n ")) expect(word.length).toBeLessThanOrEqual(75);
    expect(encodeHeaderWord("Hello")).toBe("Hello");
  });

  it("strips CR/LF from headers (header injection)", () => {
    const mime = buildMimeMessage({ to: ["a@example.com"], subject: "Hi\r\nBcc: evil@example.com", body: "x" });
    expect(mime).not.toMatch(/\r\nBcc: evil/);
  });

  it("rejects non-plain recipient addresses", () => {
    expect(assertPlainEmails([" a@example.com "], "to")).toEqual(["a@example.com"]);
    expect(() => assertPlainEmails(["Evil <a@example.com>"], "to")).toThrow(/Invalid email/);
    expect(() => assertPlainEmails(["a@example.com\r\nBcc: x@y.z"], "to")).toThrow(/Invalid email/);
  });

  it("builds alternative + inline + attachment structure", () => {
    const mime = buildMimeMessage({
      to: ["a@example.com"],
      subject: "s",
      body: "plain",
      htmlBody: '<img src="cid:att1">',
      attachments: [
        { content: Buffer.from("pdf").toString("base64"), filename: "請求書.pdf", mimeType: "application/pdf" },
        { content: Buffer.from("png").toString("base64"), filename: "a.png", mimeType: "image/png", inline: true },
      ],
    });
    expect(mime).toContain("multipart/mixed");
    expect(mime).toContain("multipart/related");
    expect(mime).toContain("multipart/alternative");
    expect(mime).toContain("Content-ID: <att1>");
    expect(mime).toContain("filename*=UTF-8''%E8%AB%8B%E6%B1%82%E6%9B%B8.pdf");
  });

  it("refuses attachments over 25MB", () => {
    const big = Buffer.alloc(26 * 1024 * 1024).toString("base64");
    expect(() => buildMimeMessage({ to: ["a@example.com"], attachments: [{ content: big }] })).toThrow(/25MB/);
  });

  it("prefixes subjects once", () => {
    expect(prefixSubject("Re", "Re: hi")).toBe("Re: hi");
    expect(prefixSubject("Fwd", "hi")).toBe("Fwd: hi");
    expect(prefixSubject("Fwd", "FW: hi")).toBe("FW: hi");
  });
});

describe("replyRecipients", () => {
  const orig = { from: "Alice <alice@example.com>", to: ["work@example.com", "bob@example.com"], cc: ["carol@example.com"] };
  it("replies to the sender, or everyone except self with replyAll", () => {
    expect(replyRecipients(orig, "work@example.com", false)).toEqual({ to: ["Alice <alice@example.com>"], cc: [] });
    expect(replyRecipients(orig, "WORK@example.com", true)).toEqual({
      to: ["Alice <alice@example.com>"],
      cc: ["bob@example.com", "carol@example.com"],
    });
  });
  it("uses Reply-To, and the original recipients when replying to own message", () => {
    expect(replyRecipients({ ...orig, replyTo: "list@example.com" }, "work@example.com", false).to).toEqual(["list@example.com"]);
    expect(replyRecipients({ ...orig, from: "Me <work@example.com>" }, "work@example.com", false).to).toEqual(["bob@example.com"]);
  });
});

describe("write permission rules", () => {
  it("requires an explicit single alias and a writable account", async () => {
    const deps = makeDeps([writer, reader], { work: fakeGmail(), univ: fakeGmail() });
    const args = { to: ["x@example.com"], subject: "s", body: "b" };
    await expect(sendMessageHandler(deps, { ...args, account: "all" })).rejects.toThrow(/single account/);
    await expect(sendMessageHandler(deps, { ...args, account: "group:x" })).rejects.toThrow(/single account/);
    await expect(sendMessageHandler(deps, { ...args, account: "univ" })).rejects.toThrow(/read-only for gmail/);
    expect(deps.gmailFor(reader).users.messages.send).not.toHaveBeenCalled();
  });
});

describe("gmail write tools", () => {
  it("sends a message with signature and reports the sending address", async () => {
    const gmail = fakeGmail();
    const deps = makeDeps([writer], { work: gmail });
    const res = await sendMessageHandler(deps, {
      account: "work",
      to: ["x@example.com"],
      subject: "件名",
      body: "本文",
      includeSignature: true,
    });
    expect(res).toMatchObject({ account: "work", from: "work@example.com", message: { id: "sent1" } });
    const mime = decodeRaw(gmail.users.messages.send.mock.calls[0]![0].requestBody.raw);
    expect(mime).toContain("To: x@example.com");
    expect(mime).toContain("Subject: =?UTF-8?B?");
    expect(decodedParts(mime)).toContain("本文\n\n-- \nTaro");
  });

  it("sends an existing draft", async () => {
    const gmail = fakeGmail();
    const res = await sendMessageHandler(makeDeps([writer], { work: gmail }), { account: "work", draftId: "d1" });
    expect(gmail.users.drafts.send).toHaveBeenCalledWith({ userId: "me", requestBody: { id: "d1" } }, expect.anything());
    expect(res.message.id).toBe("sent2");
  });

  it("replies all with threading headers, quote, and without self", async () => {
    const gmail = fakeGmail();
    await replyHandler(makeDeps([writer], { work: gmail }), { account: "work", messageId: "orig1", replyAll: true, body: "了解です" });
    const call = gmail.users.messages.send.mock.calls[0]![0];
    expect(call.requestBody.threadId).toBe("thr1");
    const mime = decodeRaw(call.requestBody.raw);
    expect(mime).toContain("In-Reply-To: <abc@mail.example.com>");
    expect(mime).toContain("References: <abc@mail.example.com>");
    expect(mime).toMatch(/To: =\?UTF-8\?B\?|To: Alice/);
    expect(mime).toContain("Cc: bob@example.com, carol@example.com");
    expect(mime).not.toMatch(/Cc:.*work@example.com/);
    expect(decodedParts(mime)).toContain("> 元の本文");
  });

  it("forwards with original attachments", async () => {
    const gmail = fakeGmail();
    const res = await forwardHandler(makeDeps([writer], { work: gmail }), {
      account: "work",
      messageId: "orig1",
      to: ["dave@example.com"],
      forwardText: "FYI",
    });
    expect(res.message.originalMessageId).toBe("orig1");
    const mime = decodeRaw(gmail.users.messages.send.mock.calls[0]![0].requestBody.raw);
    expect(mime).toContain("Content-Type: application/pdf");
    expect(decodedParts(mime)).toContain("---------- Forwarded message ---------");
    expect(decodedParts(mime)).toContain("FYI");
  });

  it("creates a reply draft threaded under the original", async () => {
    const gmail = fakeGmail();
    const res = await createDraftHandler(makeDeps([writer], { work: gmail }), { account: "work", replyToMessageId: "orig1", body: "下書き" });
    expect(res.draft).toMatchObject({ id: "d1", threadId: "thr1" });
    const req = gmail.users.drafts.create.mock.calls[0]![0].requestBody;
    expect(req.message.threadId).toBe("thr1");
    expect(decodeRaw(req.message.raw)).toContain("In-Reply-To: <abc@mail.example.com>");
  });

  it("updates a draft keeping omitted fields", async () => {
    const gmail = fakeGmail();
    gmail.users.drafts.get.mockResolvedValue({
      data: {
        id: "d1",
        message: {
          threadId: "thr1",
          payload: {
            mimeType: "text/plain",
            headers: [
              { name: "To", value: "keep@example.com" },
              { name: "Subject", value: "old subject" },
            ],
            body: { data: b64url("old body") },
          },
        },
      },
    });
    await updateDraftHandler(makeDeps([writer], { work: gmail }), { account: "work", draftId: "d1", subject: "new subject" });
    const mime = decodeRaw(gmail.users.drafts.update.mock.calls[0]![0].requestBody.message.raw);
    expect(mime).toContain("To: keep@example.com");
    expect(mime).toContain("Subject: new subject");
    expect(decodedParts(mime)).toContain("old body");
  });

  it("labels threads but refuses TRASH/SPAM labels", async () => {
    const gmail = fakeGmail();
    const deps = makeDeps([writer], { work: gmail });
    const res = await labelThreadHandler(deps, { account: "work", threadId: "t1", labelIds: ["STARRED"] }, "add");
    expect(res.thread.labelIds).toEqual(["STARRED"]);
    await expect(labelThreadHandler(deps, { account: "work", threadId: "t1", labelIds: ["TRASH"] }, "add")).rejects.toThrow(/gmail_trash_thread/);
  });

  it("trash / spam actions call the right API", async () => {
    const gmail = fakeGmail();
    const deps = makeDeps([writer], { work: gmail });
    await threadActionHandler(deps, { account: "work", threadId: "t1" }, "trash");
    expect(gmail.users.threads.trash).toHaveBeenCalled();
    await threadActionHandler(deps, { account: "work", threadId: "t1" }, "spam");
    expect(gmail.users.threads.modify).toHaveBeenCalledWith(
      { userId: "me", id: "t1", requestBody: { addLabelIds: ["SPAM"], removeLabelIds: ["INBOX"] } },
      expect.anything(),
    );
  });

  it("creates nested labels with missing parents", async () => {
    const gmail = fakeGmail();
    const res = await createLabelHandler(makeDeps([writer], { work: gmail }), {
      account: "work",
      displayName: "Projects/Alpha/Sprint-1",
      colorPreset: "LABEL_COLOR_PRESET_RED",
    });
    expect(res.label.createdParents).toEqual(["Projects/Alpha"]);
    expect(gmail.users.labels.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ requestBody: expect.objectContaining({ color: { backgroundColor: "#fb4c2f", textColor: "#ffffff" } }) }),
      expect.anything(),
    );
  });
});

describe("gmail_download_attachment", () => {
  it("returns binary files as an embedded resource", async () => {
    const gmail = fakeGmail();
    const res = await downloadAttachmentHandler(makeDeps([reader], { univ: gmail }), { account: "univ", messageId: "orig1", attachmentId: "att1" });
    // rawResult で包まれた CallToolResult
    const result = (res as unknown as { result: { content: Array<{ type: string; resource?: { mimeType: string; blob: string } }> } }).result;
    expect(result.content[1]).toMatchObject({ type: "resource", resource: { mimeType: "application/pdf", blob: Buffer.from("PDF").toString("base64") } });
  });
});

describe("gmail filters", () => {
  it("creates a filter (archive + label) and validates input", async () => {
    const { createFilterHandler, listFiltersHandler } = await import("../src/tools/gmailWrite.js");
    const filters = {
      list: vi.fn(async () => ({ data: { filter: [{ id: "f1", criteria: { from: "a@x.com" }, action: { removeLabelIds: ["INBOX"] } }] } })),
      create: vi.fn(async (p: { requestBody: object }) => ({ data: { id: "f2", ...p.requestBody } })),
    };
    const gmail = fakeGmail({ settings: { filters } });
    const deps = makeDeps([writer], { work: gmail });
    const res = await createFilterHandler(deps, { account: "work", from: "news@example.com", addLabelIds: ["L1"], removeLabelIds: ["INBOX"] });
    expect(res.filter).toEqual({ id: "f2", criteria: { from: "news@example.com" }, action: { addLabelIds: ["L1"], removeLabelIds: ["INBOX"] } });
    await expect(createFilterHandler(deps, { account: "work", addLabelIds: ["L1"] })).rejects.toThrow(/criterion/);
    await expect(createFilterHandler(deps, { account: "work", from: "x" })).rejects.toThrow(/action/);
    expect((await listFiltersHandler(deps, { account: "work" })).filters[0]?.id).toBe("f1");
  });
});
