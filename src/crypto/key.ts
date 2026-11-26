import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { CLI_NAME, ENV, type Paths } from "../config/paths.js";
import { UserFacingError } from "../errors.js";
import { KEY_BYTES } from "./aes.js";

/**
 * 暗号鍵を読み込む。優先順位: 環境変数 > 鍵ファイル。
 * OSキーチェーン対応は未決(design.md 14章)。追加するときはここに分岐を足す。
 */
export function loadKey(paths: Paths, env: NodeJS.ProcessEnv = process.env): Buffer {
  const fromEnv = env[ENV.encryptionKey];
  if (fromEnv) return parseKey(fromEnv, `environment variable ${ENV.encryptionKey}`);

  let raw: string;
  try {
    raw = fs.readFileSync(paths.keyFile, "utf8");
  } catch {
    throw new UserFacingError(
      `Encryption key not found (looked at ${ENV.encryptionKey} and ${paths.keyFile}). Run \`${CLI_NAME} init\` first.`,
    );
  }
  warnIfKeyFileTooOpen(paths.keyFile);
  return parseKey(raw, `key file ${paths.keyFile}`);
}

/** 鍵ファイルを新規作成する。既にあれば上書きしない(上書きすると既存データが復号できなくなる) */
export function createKeyFileIfMissing(keyFile: string): { created: boolean } {
  fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
  try {
    // flag "wx": ファイルが既にあれば失敗する。存在確認と作成の間の競合を避けられる
    fs.writeFileSync(keyFile, randomBytes(KEY_BYTES).toString("base64") + "\n", { mode: 0o600, flag: "wx" });
    return { created: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return { created: false };
    throw err;
  }
}

function parseKey(raw: string, source: string): Buffer {
  const key = Buffer.from(raw.trim(), "base64");
  if (key.length !== KEY_BYTES) {
    throw new UserFacingError(`Invalid encryption key in ${source}: expected ${KEY_BYTES} bytes encoded as base64.`);
  }
  return key;
}

function warnIfKeyFileTooOpen(keyFile: string): void {
  if (process.platform === "win32") return;
  const mode = fs.statSync(keyFile).mode & 0o777;
  if (mode & 0o077) {
    process.stderr.write(
      `[warn] ${keyFile} is readable by other users (mode ${mode.toString(8)}). Run: chmod 600 ${keyFile}\n`,
    );
  }
}
