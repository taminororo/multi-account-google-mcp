import { describe, expect, it } from "vitest";
import { fanOut } from "../src/routing/fanOut.js";
import { mergeByDate } from "../src/routing/merge.js";
import { makeAccount } from "./helpers.js";

const opts = { concurrency: 5, timeoutMs: 200 };

describe("fanOut", () => {
  it("keeps successes when one account fails, in input order", async () => {
    const accounts = [makeAccount("a"), makeAccount("b"), makeAccount("c")];
    const res = await fanOut(
      accounts,
      async (acc) => {
        if (acc.alias === "b") throw new Error("boom");
        await new Promise((r) => setTimeout(r, acc.alias === "a" ? 30 : 0));
        return acc.alias.toUpperCase();
      },
      opts,
    );
    expect(res.ok).toEqual([
      { account: "a", value: "A" },
      { account: "c", value: "C" },
    ]);
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0]).toMatchObject({ account: "b", message: "boom" });
  });

  it("times out per account and aborts the signal", async () => {
    let aborted = false;
    const res = await fanOut(
      [makeAccount("slow")],
      (_acc, signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            aborted = true;
          });
          setTimeout(() => resolve("late"), 1000);
        }),
      { concurrency: 1, timeoutMs: 50 },
    );
    expect(res.ok).toEqual([]);
    expect(res.errors[0]).toMatchObject({ account: "slow", reason: "timeout" });
    expect(aborted).toBe(true);
  });

  it("respects the concurrency limit", async () => {
    let running = 0;
    let peak = 0;
    const accounts = Array.from({ length: 12 }, (_, i) => makeAccount(`a${i}`));
    await fanOut(
      accounts,
      async () => {
        running++;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 10));
        running--;
      },
      { concurrency: 3, timeoutMs: 1000 },
    );
    expect(peak).toBe(3);
  });

  it("skips non-active accounts without calling the API", async () => {
    let calls = 0;
    const res = await fanOut(
      [makeAccount("ok"), makeAccount("old", { status: "expired" }), makeAccount("gone", { status: "revoked" })],
      async () => {
        calls++;
        return 1;
      },
      opts,
    );
    expect(calls).toBe(1);
    expect(res.errors.map((e) => [e.account, e.reason])).toEqual([
      ["old", "token_expired"],
      ["gone", "revoked"],
    ]);
  });
});

describe("mergeByDate", () => {
  const t = (iso: string) => ({ date: iso });
  const getTime = (x: { date?: string }) => (x.date ? Date.parse(x.date) : undefined);

  it("tags, sorts newest first, and applies the total limit", () => {
    const res = mergeByDate(
      [
        { account: "a", items: [t("2026-11-20"), t("2026-11-10")] },
        { account: "b", items: [t("2026-11-22"), t("2026-11-01")] },
      ],
      getTime,
      { perAccount: 10, total: 3 },
    );
    expect(res.results.map((r) => [r.account, r.date])).toEqual([
      ["b", "2026-11-22"],
      ["a", "2026-11-20"],
      ["a", "2026-11-10"],
    ]);
    expect(res.truncated).toBe(true);
  });

  it("applies the per-account limit and reports hasMore", () => {
    const res = mergeByDate(
      [{ account: "a", items: [t("2026-11-03"), t("2026-11-02"), t("2026-11-01")] }],
      getTime,
      { perAccount: 2, total: 10 },
    );
    expect(res.results).toHaveLength(2);
    expect(res.truncated).toBe(true);

    const more = mergeByDate([{ account: "a", items: [t("2026-11-01")], hasMore: true }], getTime, { perAccount: 5, total: 5 });
    expect(more.truncated).toBe(true);
  });

  it("puts undated items last without breaking the order", () => {
    const res = mergeByDate(
      [{ account: "a", items: [{}, t("2026-11-01"), {}, t("2026-11-05")] as Array<{ date?: string }> }],
      getTime,
      { perAccount: 10, total: 10 },
    );
    expect(res.results.map((r) => r.date)).toEqual(["2026-11-05", "2026-11-01", undefined, undefined]);
    expect(res.truncated).toBe(false);
  });

  it("sorts oldest first with order 'asc', still putting undated items last", () => {
    const res = mergeByDate(
      [
        { account: "a", items: [t("2026-11-20"), {}] as Array<{ date?: string }> },
        { account: "b", items: [t("2026-11-22"), t("2026-11-01")] },
      ],
      getTime,
      { perAccount: 10, total: 3 },
      { order: "asc" },
    );
    expect(res.results.map((r) => [r.account, r.date])).toEqual([
      ["b", "2026-11-01"],
      ["a", "2026-11-20"],
      ["b", "2026-11-22"],
    ]);
    expect(res.truncated).toBe(true);
  });
});
