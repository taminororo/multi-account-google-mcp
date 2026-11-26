import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod";
import { DecryptionError } from "../errors.js";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12; // GCM の推奨 IV 長
const AUTH_TAG_BYTES = 16;
export const KEY_BYTES = 32;

export const EncryptedBlobSchema = z.object({
  v: z.literal(1),
  iv: z.string(),
  tag: z.string(),
  ct: z.string(),
});
export type EncryptedBlob = z.infer<typeof EncryptedBlobSchema>;

/**
 * AES-256-GCM で暗号化する。
 * `aad`(追加認証データ)には「この暗号文がどのレコードのものか」を入れる。
 * 例: アカウントAのトークンの暗号文を、ファイル上でアカウントBの欄にコピーしても復号に失敗する。
 */
export function encrypt(key: Buffer, plaintext: string, aad: string): EncryptedBlob {
  assertKey(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    v: 1,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ct: ct.toString("base64"),
  };
}

export function decrypt(key: Buffer, blob: EncryptedBlob, aad: string): string {
  assertKey(key);
  try {
    const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(blob.iv, "base64"), {
      authTagLength: AUTH_TAG_BYTES,
    });
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(Buffer.from(blob.tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(blob.ct, "base64")), decipher.final()]).toString("utf8");
  } catch {
    // Node の例外メッセージは出さない(詳細は攻撃者へのヒントになりうる)
    throw new DecryptionError();
  }
}

function assertKey(key: Buffer): void {
  if (key.length !== KEY_BYTES) {
    throw new Error(`Encryption key must be ${KEY_BYTES} bytes (got ${key.length}).`);
  }
}
