import { describe, expect, it, vi } from "vitest";
import type { gmail_v1 } from "googleapis";
import { getThreadHandler, searchThreadsHandler } from "../src/tools/gmail.js";
import { listAccountsHandler } from "../src/tools/listAccounts.js";
import { decodeBody, htmlToText, splitAddressList } from "../src/providers/google/mime.js";
import { b64url, defaultSettings, makeAccount, makeDeps, metaMessage, type FakeGmail } from "./helpers.js";

/** threads: { threadId: [送信時刻(ms) の配列] } から Gmail のモックを作る */
function fakeGmail(threads: Record<string, number[]>, opts: { nextPageToken?: string } = {}): FakeGmail {
  return {
    users: {
      threads: {
        list: vi.fn(async (params: gmail_v1.Params$Resource$Users$Threads$List) => ({
          data: {
            threads: Object.keys(threads)
              .slice(0, params.maxResults ?? 100)
              .map((id) => ({ id })),
            ...(opts.nextPageToken && { nextPageToken: opts.nextPageToken }),
          },
        })),
        get: vi.fn(async (params: gmail_v1.Params$Resource$Users$Threads$Get) => ({
          data: {
            id: params.id!,
            messages: (threads[params.id!] ?? []).map((ms, i) =>
              metaMessage(`${params.id}-m${i}`, params.id!, ms, { From: "Alice <alice@example.com>", Subject: `S ${params.id}` }),
            ),
          },
        })),
      },
    },
  };
}

describe("gmail_search_threads", () => {
  it("merges accounts newest first and tags each thread", async () => {
    const accounts = [makeAccount("work"), makeAccount("personal")];
    const deps = makeDeps(accounts, {
      work: fakeGmail({ w1: [1_000, 5_000], w2: [2_000] }),
      personal: fakeGmail({ p1: [3_000] }),
    });
    const res = await searchThreadsHandler(deps, { account: "all" });
    expect(res.results.map((r) => [r.account, r.id])).toEqual([
      ["work", "w1"],
      ["personal", "p1"],
      ["work", "w2"],
    ]);
    expect(res.results[0]?.messageCount).toBe(2);
    expect(res.results[0]?.messages?.[0]?.subject).toBe("S w1");
    expect(res.results[0]?.viewUrl).toContain("authuser=work%40example.com");
    expect(res.errors).toEqual([]);
    expect(res.truncated).toBe(false);
  });

  it("returns partial results plus errors when one account fails", async () => {
    const broken: FakeGmail = {
      users: { threads: { list: vi.fn(async () => Promise.reject(new Error("quota"))), get: vi.fn() } },
    };
    const deps = makeDeps([makeAccount("work"), makeAccount("lab")], { work: fakeGmail({ w1: [1] }), lab: broken });
    const res = await searchThreadsHandler(deps, { account: "all" });
    expect(res.results.map((r) => r.account)).toEqual(["work"]);
    expect(res.errors).toEqual([{ account: "lab", reason: "api_error", message: "quota" }]);
  });

  it("limits the total to pageSize and reports truncation and page tokens", async () => {
    const deps = makeDeps([makeAccount("a"), makeAccount("b")], {
      a: fakeGmail({ a1: [10], a2: [20] }, { nextPageToken: "next-a" }),
      b: fakeGmail({ b1: [30], b2: [5] }),
    });
    const res = await searchThreadsHandler(deps, { account: "all", pageSize: 2 });
    expect(res.results.map((r) => r.id)).toEqual(["b1", "a2"]);
    expect(res.truncated).toBe(true);
    expect(res.nextPageTokens).toEqual({ a: "next-a" });
  });

  it("IDS_ONLY does not fetch thread details", async () => {
    const gmail = fakeGmail({ t1: [1] });
    const res = await searchThreadsHandler(makeDeps([makeAccount("a")], { a: gmail }), { account: "a", view: "THREAD_VIEW_IDS_ONLY" });
    expect(res.results).toEqual([{ id: "t1", viewUrl: expect.any(String), account: "a" }]);
    expect(gmail.users.threads.get).not.toHaveBeenCalled();
  });

  it("supports groups and rejects pageToken with multiple accounts", async () => {
    const deps = makeDeps([makeAccount("a", { groups: ["lab"] }), makeAccount("b")], { a: fakeGmail({ a1: [1] }), b: fakeGmail({}) });
    const res = await searchThreadsHandler(deps, { account: "group:lab" });
    expect(res.results.map((r) => r.account)).toEqual(["a"]);
    await expect(searchThreadsHandler(deps, { account: "all", pageToken: "x" })).rejects.toThrow(/single account/);
  });

  it("passes includeTrash without including spam", async () => {
    const gmail = fakeGmail({});
    await searchThreadsHandler(makeDeps([makeAccount("a")], { a: gmail }), { account: "a", query: "foo", includeTrash: true });
    expect(gmail.users.threads.list).toHaveBeenCalledWith(
      expect.objectContaining({ q: "(foo) -in:spam", includeSpamTrash: true }),
      expect.anything(),
    );
  });
});

describe("gmail_get_thread", () => {
  const thread = (messages: gmail_v1.Schema$Message[]): FakeGmail => ({
    users: { threads: { list: vi.fn(), get: vi.fn(async () => ({ data: { id: "t1", messages } })) } },
  });

  it("returns plain text bodies and attachments, excluding drafts", async () => {
    const msg = metaMessage("m1", "t1", 1_000, { From: "a@example.com", To: '"Doe, John" <j@example.com>, b@example.com' });
    msg.payload = {
      ...msg.payload,
      mimeType: "multipart/mixed",
      parts: [
        { mimeType: "text/plain", body: { data: b64url("こんにちは") }, headers: [{ name: "Content-Type", value: "text/plain; charset=UTF-8" }] },
        { mimeType: "application/pdf", filename: "a.pdf", body: { attachmentId: "att1", size: 42 } },
      ],
    };
    const draft = metaMessage("m2", "t1", 2_000, {}, { labelIds: ["DRAFT"] });
    const deps = makeDeps([makeAccount("work")], { work: thread([msg, draft]) });

    const res = await getThreadHandler(deps, { account: "work", threadId: "t1" });
    expect(res.account).toBe("work");
    expect(res.thread.messages).toHaveLength(1);
    const m = res.thread.messages[0]!;
    expect(m.plaintextBody).toBe("こんにちは");
    expect(m.toRecipients).toEqual(['"Doe, John" <j@example.com>', "b@example.com"]);
    expect(m.attachments).toEqual([{ attachmentId: "att1", filename: "a.pdf", mimeType: "application/pdf", size: 42 }]);
    expect(m.htmlBody).toBeUndefined();
  });

  it("falls back to HTML converted to text", async () => {
    const msg = metaMessage("m1", "t1", 1_000, {});
    msg.payload = { ...msg.payload, mimeType: "text/html", body: { data: b64url("<p>Hello&nbsp;<b>world</b></p><style>x{}</style>") } };
    const res = await getThreadHandler(makeDeps([makeAccount("a")], { a: thread([msg]) }), { account: "a", threadId: "t1" });
    expect(res.thread.messages[0]?.plaintextBody).toBe("Hello world");
  });

  it("rejects 'all' and uses the default account when omitted", async () => {
    const deps = makeDeps([makeAccount("a")], { a: thread([]) }, defaultSettings({ defaultAccount: "a" }));
    await expect(getThreadHandler(deps, { account: "all", threadId: "t1" })).rejects.toThrow(/one account/);
    expect((await getThreadHandler(deps, { threadId: "t1" })).account).toBe("a");
  });

  it("turns an API failure into a user-facing error with the account alias", async () => {
    const broken: FakeGmail = { users: { threads: { list: vi.fn(), get: vi.fn(async () => Promise.reject(new Error("Not Found"))) } } };
    await expect(getThreadHandler(makeDeps([makeAccount("a")], { a: broken }), { account: "a", threadId: "x" })).rejects.toThrow(
      /\[a\] api_error: Not Found/,
    );
  });
});

describe("list_accounts", () => {
  it("returns metadata only, never tokens", () => {
    const deps = makeDeps([makeAccount("work", { groups: ["univ"], description: "大学" }), makeAccount("me")], {});
    const res = listAccountsHandler(deps);
    expect(res.groups).toEqual(["univ"]);
    expect(res.defaultAccount).toBeNull();
    expect(JSON.stringify(res)).not.toMatch(/token|oauthClientId|"id"/);
  });
});

describe("mime helpers", () => {
  it("decodes ISO-2022-JP bodies (common in Japanese mail)", () => {
    // "テスト" in ISO-2022-JP
    const bytes = Buffer.from([0x1b, 0x24, 0x42, 0x25, 0x46, 0x25, 0x39, 0x25, 0x48, 0x1b, 0x28, 0x42]);
    expect(decodeBody(bytes.toString("base64url"), 'text/plain; charset="ISO-2022-JP"')).toBe("テスト");
  });

  it("splits address lists respecting quotes", () => {
    expect(splitAddressList('"A, B" <a@x>, c@x,  ')).toEqual(['"A, B" <a@x>', "c@x"]);
  });

  it("strips tags and decodes entities", () => {
    expect(htmlToText("a<br>b &amp; &lt;c&gt; &#12354;")).toBe("a\nb & <c> あ");
  });
});
