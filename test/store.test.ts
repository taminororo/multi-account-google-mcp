import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/store/store.js";
import { DecryptionError, UserFacingError } from "../src/errors.js";
import { testKey, tmpDir } from "./helpers.js";

const REFRESH = "1//super-secret-refresh-token";
const SECRET = "GOCSPX-super-secret";

function newAccount(alias: string) {
  return {
    alias,
    email: `${alias}@example.com`,
    groups: ["lab"],
    permissions: { gmail: "read", drive: "read", calendar: "read" } as const,
    oauthClientId: "default",
  };
}

describe("Store", () => {
  let file: string;
  let key: Buffer;
  let store: Store;

  beforeEach(() => {
    file = path.join(tmpDir(), "data", "store.json");
    key = testKey();
    store = new Store(file, () => key);
    store.initIfMissing();
    store.setOAuthClient("default", "cid.apps.googleusercontent.com", SECRET);
  });

  it("never writes tokens or client secrets in plaintext", () => {
    store.addAccount(newAccount("work"), { refreshToken: REFRESH, scope: "s" });
    const raw = fs.readFileSync(file, "utf8");
    expect(raw).not.toContain(REFRESH);
    expect(raw).not.toContain(SECRET);
    expect(raw).toContain("work@example.com"); // メタデータは平文(設計どおり)
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("round-trips tokens and the OAuth client", () => {
    store.addAccount(newAccount("work"), { refreshToken: REFRESH, scope: "s" });
    expect(store.getToken("work")).toEqual({ refreshToken: REFRESH, scope: "s" });
    expect(store.getOAuthClient("default")).toEqual({ clientId: "cid.apps.googleusercontent.com", clientSecret: SECRET });
  });

  it("supports many accounts (no fixed count)", () => {
    for (let i = 0; i < 30; i++) store.addAccount(newAccount(`acct${i}`), { refreshToken: `${REFRESH}${i}`, scope: "s" });
    expect(store.listAccounts()).toHaveLength(30);
    expect(store.getToken("acct17").refreshToken).toBe(`${REFRESH}17`);
  });

  it("rejects duplicate aliases and unknown OAuth clients", () => {
    store.addAccount(newAccount("work"), { refreshToken: REFRESH, scope: "s" });
    expect(() => store.addAccount(newAccount("work"), { refreshToken: REFRESH, scope: "s" })).toThrow(UserFacingError);
    expect(() =>
      store.addAccount({ ...newAccount("x"), oauthClientId: "nope" }, { refreshToken: REFRESH, scope: "s" }),
    ).toThrow(/not configured/);
  });

  it("removes accounts and clears the default if it pointed there", () => {
    store.addAccount(newAccount("work"), { refreshToken: REFRESH, scope: "s" });
    store.update((d) => {
      d.settings.defaultAccount = "work";
    });
    store.removeAccount("work");
    expect(store.listAccounts()).toEqual([]);
    expect(store.settings().defaultAccount).toBeUndefined();
    expect(() => store.removeAccount("work")).toThrow(/Unknown/);
  });

  it("lists accounts without the key, but needs it for tokens", () => {
    store.addAccount(newAccount("work"), { refreshToken: REFRESH, scope: "s" });
    const noKey = new Store(file, () => {
      throw new UserFacingError("no key");
    });
    expect(noKey.listAccounts().map((a) => a.alias)).toEqual(["work"]);
    expect(() => noKey.getToken("work")).toThrow(/no key/);
    expect(() => new Store(file, testKey).getToken("work")).toThrow(DecryptionError);
  });

  it("does not leave temp files behind", () => {
    store.addAccount(newAccount("work"), { refreshToken: REFRESH, scope: "s" });
    expect(fs.readdirSync(path.dirname(file))).toEqual(["store.json"]);
  });
});
