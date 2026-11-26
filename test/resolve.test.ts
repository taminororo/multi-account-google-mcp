import { describe, expect, it } from "vitest";
import { resolveAccounts } from "../src/accounts/resolve.js";
import { UserFacingError } from "../src/errors.js";
import { makeAccount } from "./helpers.js";

const accounts = [
  makeAccount("work", { groups: ["univ"] }),
  makeAccount("lab", { groups: ["univ", "lab"] }),
  makeAccount("personal"),
];
const aliases = (xs: { alias: string }[]) => xs.map((x) => x.alias);

describe("resolveAccounts", () => {
  it("resolves an alias, 'all' and a group", () => {
    expect(aliases(resolveAccounts("work", accounts, { mode: "read-multi" }))).toEqual(["work"]);
    expect(aliases(resolveAccounts("all", accounts, { mode: "read-multi" }))).toEqual(["work", "lab", "personal"]);
    expect(aliases(resolveAccounts("group:univ", accounts, { mode: "read-multi" }))).toEqual(["work", "lab"]);
  });

  it("uses the default account when omitted, otherwise errors", () => {
    expect(aliases(resolveAccounts(undefined, accounts, { mode: "read-multi", defaultAccount: "personal" }))).toEqual(["personal"]);
    expect(() => resolveAccounts(undefined, accounts, { mode: "read-multi" })).toThrow(/required/);
    expect(() => resolveAccounts("  ", accounts, { mode: "read-single" })).toThrow(/required/);
  });

  it("lists known aliases / groups in errors", () => {
    expect(() => resolveAccounts("nope", accounts, { mode: "read-multi" })).toThrow(/Known: work, lab, personal/);
    expect(() => resolveAccounts("group:none", accounts, { mode: "read-multi" })).toThrow(/Known groups: lab, univ/);
  });

  it("rejects 'all' and groups for single-account read tools", () => {
    expect(() => resolveAccounts("all", accounts, { mode: "read-single" })).toThrow(UserFacingError);
    expect(() => resolveAccounts("group:univ", accounts, { mode: "read-single" })).toThrow(UserFacingError);
  });

  it("write mode: requires one explicit alias, ignores the default", () => {
    expect(aliases(resolveAccounts("work", accounts, { mode: "write" }))).toEqual(["work"]);
    expect(() => resolveAccounts(undefined, accounts, { mode: "write", defaultAccount: "work" })).toThrow(/write/);
    expect(() => resolveAccounts("all", accounts, { mode: "write" })).toThrow(/single account/);
    expect(() => resolveAccounts("group:univ", accounts, { mode: "write" })).toThrow(/single account/);
  });

  it("errors on 'all' with no accounts", () => {
    expect(() => resolveAccounts("all", [], { mode: "read-multi" })).toThrow(/No accounts/);
  });
});
