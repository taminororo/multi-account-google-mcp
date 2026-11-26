import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { calendar_v3, drive_v3, gmail_v1 } from "googleapis";
import type { Account, Settings } from "../src/store/schema.js";
import type { ToolDeps } from "../src/tools/common.js";

export function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "magm-test-"));
}

export const testKey = () => randomBytes(32);

export function makeAccount(alias: string, overrides: Partial<Account> = {}): Account {
  return {
    id: `id-${alias}`,
    alias,
    email: `${alias}@example.com`,
    groups: [],
    permissions: { gmail: "read", drive: "read", calendar: "read" },
    status: "active",
    oauthClientId: "default",
    createdAt: "2026-11-23T00:00:00.000Z",
    ...overrides,
  };
}

export const defaultSettings = (overrides: Partial<Settings> = {}): Settings => ({
  concurrency: 5,
  perAccountTimeoutMs: 1000,
  ...overrides,
});

/** Gmail API の最小限のモック。threads.list / threads.get だけを持つ */
export type FakeGmail = {
  users: {
    threads: {
      list: (params: gmail_v1.Params$Resource$Users$Threads$List) => Promise<{ data: gmail_v1.Schema$ListThreadsResponse }>;
      get: (params: gmail_v1.Params$Resource$Users$Threads$Get) => Promise<{ data: gmail_v1.Schema$Thread }>;
    };
  };
};

/** サービスごとのモック。各テストは使うメソッドだけを持つオブジェクトを渡せばよい */
export type FakeClients = {
  drive?: Record<string, unknown>;
  calendar?: Record<string, unknown>;
};

export function makeDeps(
  accounts: Account[],
  gmailByAlias: Record<string, FakeGmail | unknown>,
  settings = defaultSettings(),
  extra: FakeClients = {},
): ToolDeps & { statusChanges: Array<[string, string]> } {
  const statusChanges: Array<[string, string]> = [];
  const pick = <T>(kind: string, map: Record<string, unknown> | undefined, a: Account): T => {
    const c = map?.[a.alias];
    if (!c) throw new Error(`no fake ${kind} for ${a.alias}`);
    return c as T;
  };
  return {
    listAccounts: () => accounts,
    settings: () => settings,
    gmailFor: (a) => pick<gmail_v1.Gmail>("gmail", gmailByAlias, a),
    driveFor: (a) => pick<drive_v3.Drive>("drive", extra.drive, a),
    calendarFor: (a) => pick<calendar_v3.Calendar>("calendar", extra.calendar, a),
    markAccountStatus: (alias, status) => statusChanges.push([alias, status]),
    statusChanges,
  };
}

/** gaxios が投げるエラーの形を真似る */
export function googleError(status: number, data: unknown, message = `Request failed with status code ${status}`): Error {
  return Object.assign(new Error(message), { response: { status, data } });
}

export const b64url = (s: string, encoding: BufferEncoding = "utf8") => Buffer.from(s, encoding).toString("base64url");

export function metaMessage(id: string, threadId: string, ms: number, headers: Record<string, string>, extra: Partial<gmail_v1.Schema$Message> = {}): gmail_v1.Schema$Message {
  return {
    id,
    threadId,
    internalDate: String(ms),
    labelIds: ["INBOX"],
    snippet: `snippet of ${id}`,
    payload: { headers: Object.entries(headers).map(([name, value]) => ({ name, value })) },
    ...extra,
  };
}
