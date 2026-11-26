import { describe, expect, it } from "vitest";
import { classifyError } from "../src/routing/classifyError.js";
import { searchThreadsHandler } from "../src/tools/gmail.js";
import { googleError, makeAccount, makeDeps } from "./helpers.js";

describe("classifyError", () => {
  it("invalid_grant → token_expired and marks the account expired", () => {
    const c = classifyError(googleError(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." }));
    expect(c).toMatchObject({ reason: "token_expired", accountStatus: "expired" });
    expect(c.message).toMatch(/account reauth/);
  });

  it("401 → token_expired without changing status", () => {
    const c = classifyError(googleError(401, { error: { code: 401, status: "UNAUTHENTICATED" } }));
    expect(c.reason).toBe("token_expired");
    expect(c.accountStatus).toBeUndefined();
  });

  it("distinguishes missing scope, rate limit, and disabled API in the message", () => {
    expect(classifyError(googleError(403, { error: { errors: [{ reason: "insufficientPermissions" }] } })).message).toMatch(/scope/);
    expect(classifyError(googleError(429, { error: { status: "RESOURCE_EXHAUSTED" } })).message).toMatch(/Rate limited/);
    expect(classifyError(googleError(403, { error: { errors: [{ reason: "accessNotConfigured" }] } })).message).toMatch(/not enabled/);
  });

  it("redacts tokens that leak into messages", () => {
    const c = classifyError(new Error("failed with ya29.a0AfH6SMBsecret and 1//0gRefreshSecret"));
    expect(c).toEqual({ reason: "api_error", message: "failed with [REDACTED] and [REDACTED]" });
  });

  it("tool calls mark expired accounts through deps", async () => {
    const broken = {
      users: { threads: { list: async () => Promise.reject(googleError(400, { error: "invalid_grant" })), get: async () => ({ data: {} }) } },
    };
    const deps = makeDeps([makeAccount("old")], { old: broken });
    const res = await searchThreadsHandler(deps, { account: "old" });
    expect(res.errors[0]?.reason).toBe("token_expired");
    expect(deps.statusChanges).toEqual([["old", "expired"]]);
  });
});
