import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decrypt, encrypt } from "../src/crypto/aes.js";
import { createKeyFileIfMissing, loadKey } from "../src/crypto/key.js";
import { DecryptionError } from "../src/errors.js";
import { testKey, tmpDir } from "./helpers.js";

describe("AES-256-GCM", () => {
  it("round-trips", () => {
    const key = testKey();
    const blob = encrypt(key, "1//refresh-token", "account-token:a");
    expect(blob.ct).not.toContain("refresh");
    expect(decrypt(key, blob, "account-token:a")).toBe("1//refresh-token");
  });

  it("uses a fresh IV every time", () => {
    const key = testKey();
    expect(encrypt(key, "x", "aad").iv).not.toBe(encrypt(key, "x", "aad").iv);
  });

  it("rejects a different AAD (ciphertext moved to another record)", () => {
    const key = testKey();
    const blob = encrypt(key, "secret", "account-token:a");
    expect(() => decrypt(key, blob, "account-token:b")).toThrow(DecryptionError);
  });

  it("rejects a wrong key and tampered ciphertext", () => {
    const key = testKey();
    const blob = encrypt(key, "secret", "aad");
    expect(() => decrypt(testKey(), blob, "aad")).toThrow(DecryptionError);
    const tampered = { ...blob, ct: Buffer.from("tampered").toString("base64") };
    expect(() => decrypt(key, tampered, "aad")).toThrow(DecryptionError);
  });
});

describe("key loading", () => {
  it("creates a 0600 key file once and never overwrites it", () => {
    const keyFile = path.join(tmpDir(), "nested", "master.key");
    expect(createKeyFileIfMissing(keyFile)).toEqual({ created: true });
    const first = fs.readFileSync(keyFile, "utf8");
    expect(createKeyFileIfMissing(keyFile)).toEqual({ created: false });
    expect(fs.readFileSync(keyFile, "utf8")).toBe(first);
    if (process.platform !== "win32") expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);

    const key = loadKey({ dataDir: "", storeFile: "", keyFile }, {});
    expect(key.length).toBe(32);
  });

  it("prefers the environment variable", () => {
    const envKey = testKey();
    const key = loadKey({ dataDir: "", storeFile: "", keyFile: "/nonexistent" }, { MAGM_ENCRYPTION_KEY: envKey.toString("base64") });
    expect(key.equals(envKey)).toBe(true);
  });

  it("explains how to fix a missing key", () => {
    expect(() => loadKey({ dataDir: "", storeFile: "", keyFile: "/nonexistent" }, {})).toThrow(/init/);
  });
});
