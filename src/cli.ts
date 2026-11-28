#!/usr/bin/env node
import { Command } from "commander";
import { APP_NAME, CLI_NAME, ENV, resolvePaths } from "./config/paths.js";
import { createKeyFileIfMissing, loadKey } from "./crypto/key.js";
import { UserFacingError } from "./errors.js";
import {
  GMAIL_FILTER_SCOPE,
  GOOGLE_SCOPES,
  REQUIRED_SCOPES,
  authorizeWithLoopback,
  revokeRefreshToken,
  type AuthorizationResult,
  type OAuthClientCredentials,
} from "./providers/google/oauth.js";
import { GoogleClientFactory } from "./providers/google/clients.js";
import { classifyError } from "./routing/classifyError.js";
import { spawnSync } from "node:child_process";
import path from "node:path";
import {
  AliasSchema,
  GroupNameSchema,
  PermissionLevelSchema,
  ServiceSchema,
  type Account,
  type Permissions,
} from "./store/schema.js";
import { Store } from "./store/store.js";
import { SERVER_VERSION, serveStdio } from "./server.js";
import type { ToolDeps } from "./tools/common.js";
import {
  MIN_PASSWORD_LENGTH,
  defaultHttpStatePath,
  revokeAllHttpTokens,
  setOwnerPassword,
  startHttpServer,
} from "./http/index.js";
import { ask, askHidden, confirm } from "./cli/prompt.js";
import { openUrl } from "./cli/openUrl.js";
import { redactSecrets } from "./util/redact.js";

const DEFAULT_OAUTH_CLIENT_ID = "default";

const paths = resolvePaths();
const store = new Store(paths.storeFile, () => loadKey(paths));
const httpStatePath = defaultHttpStatePath(paths);
const out = (line = "") => process.stderr.write(line + "\n");

const program = new Command()
  .name(CLI_NAME)
  .description(`${APP_NAME}: one MCP server for multiple Google accounts`)
  .version(SERVER_VERSION);

// ---------- init ----------
program
  .command("init")
  .description("Create the data directory, the encryption key and an empty store")
  .action(() => {
    if (process.env[ENV.encryptionKey]) {
      out(`Using encryption key from ${ENV.encryptionKey} (no key file created).`);
    } else {
      const { created } = createKeyFileIfMissing(paths.keyFile);
      out(created ? `Created encryption key: ${paths.keyFile}` : `Encryption key already exists: ${paths.keyFile}`);
    }
    const { created } = store.initIfMissing();
    out(created ? `Created store: ${paths.storeFile}` : `Store already exists: ${paths.storeFile}`);
    out();
    out(`Back up the key file separately from the store. Without it, stored tokens cannot be decrypted.`);
    out(`Next: ${CLI_NAME} oauth setup`);
  });

// ---------- oauth setup ----------
const oauth = program.command("oauth").description("Manage the Google OAuth client");
oauth
  .command("setup")
  .description("Register the OAuth client (client ID / secret) created in Google Cloud")
  .option("--client-id <id>", "OAuth client ID (prompted if omitted)")
  .action(async (opts: { clientId?: string }) => {
    // 案内文は design.md 11章「oauth setup の案内で必ず扱うこと」。ステップ5で画像付きに磨く
    out("Set up a Google Cloud OAuth client (one-time):");
    out("  1. Create a project at https://console.cloud.google.com/");
    out("  2. Enable the Gmail API, Google Drive API and Google Calendar API");
    out("  3. Configure the OAuth consent screen (External) and add these scopes:");
    for (const s of GOOGLE_SCOPES) out(`       ${s}`);
    out("  4. IMPORTANT: set the publishing status to 'In production'.");
    out("     In 'Testing', refresh tokens expire after 7 days.");
    out("  5. Create an OAuth client ID of type 'Desktop app'");
    out("  6. Paste the client ID and secret below");
    out();
    const clientId = (opts.clientId ?? process.env[ENV.oauthClientId] ?? (await ask("Client ID: "))).trim();
    // シークレットより先に ID を検証する(誤った ID のために、シークレットの入力をさせない)。
    // 誤った ID を保存すると、account add でブラウザに Google のエラーが出るまで気づけないため、ここで止める
    if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(clientId)) {
      throw new UserFacingError(
        `The client ID must look like '123456789-abc.apps.googleusercontent.com' (got '${clientId}'). Nothing was saved.`,
      );
    }
    const clientSecret = (process.env[ENV.oauthClientSecret] ?? (await askHidden("Client secret (hidden): "))).trim();
    if (!clientSecret) throw new UserFacingError("Client secret is required.");
    store.setOAuthClient(DEFAULT_OAUTH_CLIENT_ID, clientId, clientSecret);
    out(`Saved OAuth client '${DEFAULT_OAUTH_CLIENT_ID}'. Next: ${CLI_NAME} account add <alias>`);
  });

// ---------- account ----------
const account = program.command("account").description("Manage connected Google accounts");

/**
 * ブラウザで認可し、必須スコープを確認する(add と reauth で共通)。
 * 必須スコープが無ければ、受け取ったトークンを取り消してから中止する(使えないトークンを残さないため)。
 */
async function authorizeChecked(
  creds: OAuthClientCredentials,
  opts: { loginHint?: string | undefined; gmailFilters?: boolean | undefined },
): Promise<AuthorizationResult> {
  const result = await authorizeWithLoopback(creds, {
    openUrl,
    loginHint: opts.loginHint,
    extraScopes: opts.gmailFilters ? [GMAIL_FILTER_SCOPE] : [],
  });
  const missingRequired = REQUIRED_SCOPES.filter((s) => !result.grantedScopes.includes(s));
  if (missingRequired.length) {
    await revokeRefreshToken(creds, result.refreshToken).catch(() => undefined);
    throw new UserFacingError(`Required permission was not granted: ${missingRequired.join(", ")}. Run the command again and allow Gmail access.`);
  }
  const wanted = [...GOOGLE_SCOPES, ...(opts.gmailFilters ? [GMAIL_FILTER_SCOPE] : [])];
  const missingOptional = wanted.filter((s) => !result.grantedScopes.includes(s));
  if (missingOptional.length) out(`[warn] Not granted (related tools won't work): ${missingOptional.join(", ")}`);
  return result;
}

account
  .command("add <alias>")
  .description("Sign in to a Google account in the browser and register it under <alias>")
  .option("--description <text>", "What this account is for (helps Claude pick the right account)")
  .option("--group <name...>", "Group(s) this account belongs to (repeatable)")
  .option("--read-only", "Allow only read operations for this account")
  .option("--login-hint <email>", "Pre-fill the Google sign-in with this email")
  .option("--gmail-filters", "Also request permission to manage Gmail filters (gmail.settings.basic)")
  .action(
    async (
      aliasArg: string,
      opts: { description?: string; group?: string[]; readOnly?: boolean; loginHint?: string; gmailFilters?: boolean },
    ) => {
      const alias = parseOrThrow(AliasSchema, aliasArg, "alias");
      const groups = [...new Set((opts.group ?? []).map((g) => parseOrThrow(GroupNameSchema, g, "group")))];
      if (store.findAccount(alias)) throw new UserFacingError(`Account alias '${alias}' already exists.`);

      const creds = store.getOAuthClient(DEFAULT_OAUTH_CLIENT_ID);
      const result = await authorizeChecked(creds, opts);

      const duplicate = store.listAccounts().find((a) => a.email === result.email);
      if (duplicate) {
        throw new UserFacingError(`${result.email} is already registered as '${duplicate.alias}'.`);
      }

      const level = opts.readOnly ? "read" : "write";
      const permissions: Permissions = { gmail: level, drive: level, calendar: level };
      store.addAccount(
        {
          alias,
          email: result.email,
          ...(opts.description && { description: opts.description }),
          groups,
          permissions,
          oauthClientId: DEFAULT_OAUTH_CLIENT_ID,
        },
        { refreshToken: result.refreshToken, scope: result.grantedScopes.join(" ") },
      );
      out(`Added '${alias}' (${result.email}).`);
    },
  );

account
  .command("reauth <alias>")
  .description("Sign in again for an expired or revoked account (keeps alias, groups and permissions)")
  .option("--gmail-filters", "Also request permission to manage Gmail filters (gmail.settings.basic)")
  .action(async (alias: string, opts: { gmailFilters?: boolean }) => {
    const target = store.findAccount(alias);
    if (!target) throw new UserFacingError(`Unknown account '${alias}'.`);
    const creds = store.getOAuthClient(target.oauthClientId);
    const result = await authorizeChecked(creds, { loginHint: target.email, gmailFilters: opts.gmailFilters });
    if (result.email.toLowerCase() !== target.email.toLowerCase()) {
      // 別アカウントのトークンで上書きすると、エイリアスと中身が食い違う
      await revokeRefreshToken(creds, result.refreshToken).catch(() => undefined);
      throw new UserFacingError(`Signed in as ${result.email}, but '${alias}' is ${target.email}. Nothing was changed.`);
    }
    // 古いリフレッシュトークンは取り消さない。Google の取り消しは「許可そのもの」を消すので、新しいトークンまで無効になる
    store.replaceToken(alias, { refreshToken: result.refreshToken, scope: result.grantedScopes.join(" ") });
    out(`Re-authorized '${alias}' (${target.email}). Status: ACTIVE`);
  });

account
  .command("edit <alias>")
  .description("Change an account's description, groups or permissions")
  .option("--description <text>", "New description (use an empty string to clear)")
  .option("--add-group <name...>", "Add to group(s)")
  .option("--remove-group <name...>", "Remove from group(s)")
  .option("--read-only", "Set all services to read-only")
  .option("--read-write", "Allow writes for all services")
  .option("--permission <service=level...>", "Per service, e.g. --permission gmail=write drive=read")
  .action(
    (
      alias: string,
      opts: {
        description?: string;
        addGroup?: string[];
        removeGroup?: string[];
        readOnly?: boolean;
        readWrite?: boolean;
        permission?: string[];
      },
    ) => {
      const target = store.findAccount(alias);
      if (!target) throw new UserFacingError(`Unknown account '${alias}'.`);
      if (opts.readOnly && opts.readWrite) throw new UserFacingError("Use either --read-only or --read-write, not both.");

      const patch: Partial<Pick<Account, "description" | "groups" | "permissions">> = {};
      if (opts.description !== undefined) patch.description = opts.description;
      if (opts.addGroup || opts.removeGroup) {
        const add = (opts.addGroup ?? []).map((g) => parseOrThrow(GroupNameSchema, g, "group"));
        const remove = new Set(opts.removeGroup ?? []);
        patch.groups = [...new Set([...target.groups, ...add])].filter((g) => !remove.has(g));
      }
      const permissions: Permissions = { ...target.permissions };
      if (opts.readOnly) permissions.gmail = permissions.drive = permissions.calendar = "read";
      if (opts.readWrite) permissions.gmail = permissions.drive = permissions.calendar = "write";
      for (const p of opts.permission ?? []) {
        const [service, level] = p.split("=");
        permissions[parseOrThrow(ServiceSchema, service ?? "", "service")] = parseOrThrow(PermissionLevelSchema, level ?? "", "level");
      }
      if (opts.readOnly || opts.readWrite || opts.permission) patch.permissions = permissions;

      if (Object.keys(patch).length === 0) throw new UserFacingError("Nothing to change. See --help.");
      const updated = store.updateAccount(alias, patch);
      out(
        `Updated '${alias}': groups=[${updated.groups.join(",")}] gmail=${updated.permissions.gmail} ` +
          `drive=${updated.permissions.drive} calendar=${updated.permissions.calendar}`,
      );
    },
  );

account
  .command("list")
  .description("Show all accounts and their status")
  .action(() => {
    const accounts = store.listAccounts();
    if (accounts.length === 0) {
      out(`No accounts yet. Run: ${CLI_NAME} account add <alias>`);
      return;
    }
    // 一覧は stdout に出す(パイプで加工できるように)。秘密情報は含まない
    console.table(
      accounts.map((a) => ({
        alias: a.alias,
        email: a.email,
        status: a.status.toUpperCase(),
        groups: a.groups.join(","),
        gmail: a.permissions.gmail,
        drive: a.permissions.drive,
        calendar: a.permissions.calendar,
        description: a.description ?? "",
      })),
    );
  });

account
  .command("check")
  .description("Verify each account's refresh token with Google and mark expired ones (exit code 2 if any expired)")
  .action(async () => {
    // status が EXPIRED になるのは、ツールの呼び出しで invalid_grant を受けたときだけ。
    // 使っていないアカウントの失効は一覧に出ないので、ここで実際にアクセストークンを取得して確かめる
    const accounts = store.listAccounts();
    const timeoutMs = store.settings().perAccountTimeoutMs;
    const factory = new GoogleClientFactory(store);
    const results = await Promise.all(
      accounts.map(async (a) => {
        try {
          await Promise.race([
            factory.authFor(a).getAccessToken(),
            new Promise((_, reject) => setTimeout(() => reject(new Error(`Timed out after ${timeoutMs} ms`)), timeoutMs).unref()),
          ]);
          if (a.status !== "active") store.setAccountStatus(a.alias, "active");
          return { alias: a.alias, result: "OK" };
        } catch (err) {
          const c = classifyError(err);
          if (c.accountStatus) {
            store.setAccountStatus(a.alias, c.accountStatus);
            return { alias: a.alias, result: c.accountStatus.toUpperCase(), detail: `run: ${CLI_NAME} account reauth ${a.alias}` };
          }
          // ネットワーク障害などは失効と区別する(status は変えない)
          return { alias: a.alias, result: "ERROR", detail: c.message };
        }
      }),
    );
    for (const r of results) out(`${r.result.padEnd(8)} ${r.alias}${r.detail ? `  (${r.detail})` : ""}`);
    if (results.some((r) => r.result === "EXPIRED" || r.result === "REVOKED")) process.exitCode = 2;
    else if (results.some((r) => r.result === "ERROR")) process.exitCode = 1;
  });

account
  .command("remove <alias>")
  .description("Revoke the account's token at Google, then delete it locally")
  .option("-y, --yes", "Do not ask for confirmation")
  .option("--force", "Delete locally even if revoking at Google fails (e.g. offline)")
  .action(async (alias: string, opts: { yes?: boolean; force?: boolean }) => {
    const target = store.findAccount(alias);
    if (!target) throw new UserFacingError(`Unknown account '${alias}'.`);
    if (!opts.yes && !(await confirm(`Remove '${alias}' (${target.email})?`))) {
      out("Cancelled.");
      return;
    }

    try {
      await revokeRefreshToken(store.getOAuthClient(target.oauthClientId), store.getToken(alias).refreshToken);
      out("Revoked the token at Google.");
    } catch (err) {
      const status = (err as { response?: { status?: number } }).response?.status;
      // 400 は「既に無効なトークン」。ローカルを消して問題ない
      if (status === 400) {
        out("Token was already invalid at Google.");
      } else if (opts.force) {
        out(`[warn] Could not revoke at Google (${redactSecrets(String(err))}). Deleting locally anyway (--force).`);
        out("       Revoke manually at https://myaccount.google.com/permissions");
      } else {
        throw new UserFacingError(`Could not revoke at Google: ${redactSecrets(String(err))}. Retry, or use --force.`);
      }
    }
    store.removeAccount(alias);
    out(`Removed '${alias}'.`);
  });

// ---------- config ----------
const config = program.command("config").description("Show or change server settings");

config
  .command("show")
  .description("Show current settings")
  .action(() => {
    const settings = store.settings();
    out(`default-account: ${settings.defaultAccount ?? "(none: 'account' is required in tool calls)"}`);
    out(`concurrency:     ${settings.concurrency}`);
    out(`timeout-ms:      ${settings.perAccountTimeoutMs}`);
    out(`store:           ${paths.storeFile}`);
    out(`key file:        ${process.env[ENV.encryptionKey] ? `(from ${ENV.encryptionKey})` : paths.keyFile}`);
  });

config
  .command("set <key> <value>")
  .description("Set default-account | concurrency | timeout-ms")
  .action((key: string, value: string) => {
    const asInt = () => {
      const n = Number(value);
      if (!Number.isInteger(n)) throw new UserFacingError(`'${value}' is not an integer.`);
      return n;
    };
    switch (key) {
      case "default-account":
        store.updateSettings({ defaultAccount: value });
        break;
      case "concurrency":
        store.updateSettings({ concurrency: asInt() });
        break;
      case "timeout-ms":
        store.updateSettings({ perAccountTimeoutMs: asInt() });
        break;
      default:
        throw new UserFacingError(`Unknown setting '${key}'. Use default-account, concurrency or timeout-ms.`);
    }
    out(`Set ${key} = ${value}`);
  });

config
  .command("unset <key>")
  .description("Unset default-account")
  .action((key: string) => {
    if (key !== "default-account") throw new UserFacingError("Only default-account can be unset.");
    store.updateSettings({ defaultAccount: undefined });
    out("Unset default-account. Read tools now require 'account'.");
  });

// ---------- connect ----------
const connect = program.command("connect").description("Register this server with an MCP client");

connect
  .command("claude-code")
  .description("Run `claude mcp add` for this server (stdio)")
  .option("--name <name>", "Server name in Claude Code", "google-hub")
  .option("--scope <scope>", "Claude Code config scope: local | user | project", "user")
  .option("--dry-run", "Print the command instead of running it")
  .action((opts: { name: string; scope: string; dryRun?: boolean }) => {
    if (!["local", "user", "project"].includes(opts.scope)) throw new UserFacingError("--scope must be local, user or project.");
    if (opts.scope === "project") out("[warn] project scope writes .mcp.json into the repository; it will contain local paths.");
    if (process.env[ENV.encryptionKey]) {
      // -e で渡すと ~/.claude.json に鍵が平文で残るので、鍵そのものは渡さない
      out(`[warn] ${ENV.encryptionKey} is set but will NOT be passed to Claude Code. Use a key file (${CLI_NAME} init) instead.`);
    }
    // PATH に依存しないよう、今動いている node とこのスクリプトの絶対パスで登録する
    const script = path.resolve(process.argv[1] ?? "");
    const envArgs = [ENV.dataDir, ENV.keyFile].flatMap((k) => (process.env[k] ? ["-e", `${k}=${process.env[k]}`] : []));
    const args = ["mcp", "add", "--scope", opts.scope, ...envArgs, opts.name, "--", process.execPath, script, "serve"];
    if (opts.dryRun) {
      console.log(["claude", ...args].map((a) => (/[\s"']/.test(a) ? JSON.stringify(a) : a)).join(" "));
      return;
    }
    const r = spawnSync("claude", args, { stdio: "inherit" });
    if (r.error) throw new UserFacingError(`Could not run 'claude' (${r.error.message}). Is Claude Code installed and on PATH?`);
    if (r.status !== 0) throw new UserFacingError(`'claude mcp add' exited with status ${r.status}.`);
    out(`Registered '${opts.name}'. Restart Claude Code sessions to load it.`);
  });

// ---------- serve ----------
function buildDeps(): ToolDeps {
  if (!store.exists()) throw new UserFacingError(`Not initialized. Run \`${CLI_NAME} init\` first.`);
  const google = new GoogleClientFactory(store);
  return {
    listAccounts: () => store.listAccounts(),
    settings: () => store.settings(),
    gmailFor: (a) => google.gmailFor(a),
    driveFor: (a) => google.driveFor(a),
    calendarFor: (a) => google.calendarFor(a),
    markAccountStatus: (alias, status) => store.setAccountStatus(alias, status),
  };
}

program
  .command("serve")
  .description("Start the MCP server (stdio for Claude Code by default; --http for Claude.ai)")
  .option("--http", "Serve Streamable HTTP with MCP authorization instead of stdio")
  .option("--public-url <url>", `Public https origin, e.g. https://mcp.example.com (or ${ENV.publicUrl})`)
  .option("--host <host>", `Bind address (default 127.0.0.1, or ${ENV.httpHost})`)
  .option("--port <port>", `Port (default 8787, or ${ENV.httpPort})`)
  .action(async (opts: { http?: boolean; publicUrl?: string; host?: string; port?: string }) => {
    const deps = buildDeps();
    if (!opts.http) {
      await serveStdio(deps);
      return;
    }
    const publicUrl = opts.publicUrl ?? process.env[ENV.publicUrl];
    if (!publicUrl) throw new UserFacingError(`--public-url (or ${ENV.publicUrl}) is required with --http.`);
    const origins = process.env[ENV.httpAllowedRedirectOrigins]
      ?.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const port = Number(opts.port ?? process.env[ENV.httpPort] ?? 8787);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new UserFacingError(`Invalid port '${opts.port}'.`);
    const srv = await startHttpServer({
      deps,
      publicUrl,
      statePath: httpStatePath,
      host: opts.host ?? process.env[ENV.httpHost] ?? "127.0.0.1",
      port,
      ...(origins?.length && { allowedRedirectOrigins: origins }),
    });
    out(`Listening on ${srv.url} (public MCP endpoint: ${srv.mcpUrl})`);
    const stop = () => void srv.close().finally(() => process.exit(0));
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });

// ---------- http(Claude.ai 用のリモートモード) ----------
const httpCmd = program.command("http").description("Manage the HTTP (Claude.ai) mode");

httpCmd
  .command("set-password")
  .description("Set the owner password asked at /authorize when connecting from Claude.ai")
  .action(async () => {
    const pw = await askHidden(`New owner password (min ${MIN_PASSWORD_LENGTH} chars, hidden): `);
    const again = await askHidden("Repeat: ");
    if (pw !== again) throw new UserFacingError("Passwords do not match.");
    await setOwnerPassword(httpStatePath, pw);
    out(`Saved (scrypt hash) to ${httpStatePath}.`);
  });

httpCmd
  .command("revoke-all")
  .description("Revoke all MCP client tokens and registrations (Claude.ai must reconnect)")
  .option("-y, --yes", "Do not ask for confirmation")
  .action(async (opts: { yes?: boolean }) => {
    if (!opts.yes && !(await confirm("Revoke all connected MCP clients?"))) {
      out("Cancelled.");
      return;
    }
    const r = revokeAllHttpTokens(httpStatePath);
    out(`Revoked ${r.accessTokens} access / ${r.refreshTokens} refresh tokens, removed ${r.clients} clients.`);
  });

function parseOrThrow<T>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { issues: Array<{ message: string }> } } }, value: string, label: string): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new UserFacingError(`Invalid ${label} '${value}': ${r.error.issues[0]?.message ?? "invalid"}`);
  return r.data;
}

program.parseAsync(process.argv).catch((err: unknown) => {
  if (err instanceof UserFacingError) {
    out(`Error: ${err.message}`);
  } else {
    out(`Unexpected error: ${redactSecrets(err instanceof Error ? (err.stack ?? err.message) : String(err))}`);
  }
  process.exitCode = 1;
});
