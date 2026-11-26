import { describe, expect, it, vi } from "vitest";
import {
  buildWindows,
  findFreeSlots,
  formatInTimeZone,
  mergeIntervals,
  subtractIntervals,
  zonedTimeToUtc,
  type Interval,
} from "../src/providers/google/calendar.js";
import {
  createEventHandler,
  deleteEventHandler,
  findFreeTimeHandler,
  getEventHandler,
  listCalendarsHandler,
  listEventsHandler,
  updateEventHandler,
} from "../src/tools/calendar.js";
import type { Account } from "../src/store/schema.js";
import { defaultSettings, googleError, makeAccount, makeDeps } from "./helpers.js";

const T = (iso: string) => Date.parse(iso);
const iv = (s: string, e: string): Interval => ({ start: T(s), end: T(e) });
const isoUtc = (xs: Interval[]) => xs.map((x) => [new Date(x.start).toISOString(), new Date(x.end).toISOString()]);

const writable = (alias: string, overrides: Partial<Account> = {}) =>
  makeAccount(alias, { permissions: { gmail: "read", drive: "read", calendar: "write" }, ...overrides });

// ============================================================
// 純粋関数
// ============================================================

describe("interval math", () => {
  it("merges overlapping and adjacent intervals, drops empty ones", () => {
    expect(
      isoUtc(
        mergeIntervals([
          iv("2026-11-24T03:00Z", "2026-11-24T04:00Z"),
          iv("2026-11-24T01:00Z", "2026-11-24T02:00Z"),
          iv("2026-11-24T02:00Z", "2026-11-24T02:30Z"), // 接している
          iv("2026-11-24T03:30Z", "2026-11-24T05:00Z"), // 重なっている
          iv("2026-11-24T06:00Z", "2026-11-24T06:00Z"), // 長さ0
        ]),
      ),
    ).toEqual([
      ["2026-11-24T01:00:00.000Z", "2026-11-24T02:30:00.000Z"],
      ["2026-11-24T03:00:00.000Z", "2026-11-24T05:00:00.000Z"],
    ]);
  });

  it("subtracts busy from a window, clipping at the edges", () => {
    const w = iv("2026-11-24T00:00Z", "2026-11-24T10:00Z");
    expect(
      isoUtc(
        subtractIntervals(w, [
          iv("2026-11-23T22:00Z", "2026-11-24T01:00Z"), // 枠の前からはみ出す
          iv("2026-11-24T04:00Z", "2026-11-24T05:00Z"),
          iv("2026-11-24T09:00Z", "2026-11-24T12:00Z"), // 枠の後ろにはみ出す
          iv("2026-11-25T00:00Z", "2026-11-25T01:00Z"), // 枠の外
        ]),
      ),
    ).toEqual([
      ["2026-11-24T01:00:00.000Z", "2026-11-24T04:00:00.000Z"],
      ["2026-11-24T05:00:00.000Z", "2026-11-24T09:00:00.000Z"],
    ]);
  });

  it("returns nothing when busy covers the whole window, and the window when nothing is busy", () => {
    const w = iv("2026-11-24T00:00Z", "2026-11-24T01:00Z");
    expect(subtractIntervals(w, [iv("2026-11-23T00:00Z", "2026-11-25T00:00Z")])).toEqual([]);
    expect(subtractIntervals(w, [])).toEqual([w]);
  });

  it("keeps only slots that are long enough (exact length counts)", () => {
    const windows = [iv("2026-11-24T00:00Z", "2026-11-24T03:00Z")];
    const busy = [iv("2026-11-24T00:30Z", "2026-11-24T02:00Z")];
    expect(isoUtc(findFreeSlots(windows, busy, 30 * 60_000))).toEqual([
      ["2026-11-24T00:00:00.000Z", "2026-11-24T00:30:00.000Z"],
      ["2026-11-24T02:00:00.000Z", "2026-11-24T03:00:00.000Z"],
    ]);
    expect(isoUtc(findFreeSlots(windows, busy, 31 * 60_000))).toEqual([
      ["2026-11-24T02:00:00.000Z", "2026-11-24T03:00:00.000Z"],
    ]);
  });
});

describe("time zones (Intl based, DST safe)", () => {
  it("converts local wall time to UTC", () => {
    expect(new Date(zonedTimeToUtc(2026, 11, 24, 9, 0, "Asia/Tokyo")).toISOString()).toBe("2026-11-24T00:00:00.000Z");
    // 米国の夏時間開始(2026-03-08)の前後で、同じ 09:00 の UTC がずれる
    expect(new Date(zonedTimeToUtc(2026, 3, 7, 9, 0, "America/New_York")).toISOString()).toBe("2026-03-07T14:00:00.000Z");
    expect(new Date(zonedTimeToUtc(2026, 3, 8, 9, 0, "America/New_York")).toISOString()).toBe("2026-03-08T13:00:00.000Z");
    // 夏時間終了(2026-11-01)
    expect(new Date(zonedTimeToUtc(2026, 10, 31, 9, 0, "America/New_York")).toISOString()).toBe("2026-10-31T13:00:00.000Z");
    expect(new Date(zonedTimeToUtc(2026, 11, 1, 9, 0, "America/New_York")).toISOString()).toBe("2026-11-01T14:00:00.000Z");
  });

  it("maps a non-existent local time (spring-forward gap) to the time after the switch", () => {
    // 2026-03-08 02:30 は New York に存在しない → 03:30 EDT = 07:30Z
    expect(new Date(zonedTimeToUtc(2026, 3, 8, 2, 30, "America/New_York")).toISOString()).toBe("2026-03-08T07:30:00.000Z");
  });

  it("maps an ambiguous local time (fall-back) to the first occurrence", () => {
    // 2026-11-01 01:30 は2回ある。1回目は EDT(-04:00)= 05:30Z
    expect(new Date(zonedTimeToUtc(2026, 11, 1, 1, 30, "America/New_York")).toISOString()).toBe("2026-11-01T05:30:00.000Z");
  });

  it("formats with the right offset", () => {
    expect(formatInTimeZone(T("2026-11-24T00:00:00Z"), "Asia/Tokyo")).toBe("2026-11-24T09:00:00+09:00");
    expect(formatInTimeZone(T("2026-03-07T14:00:00Z"), "America/New_York")).toBe("2026-03-07T09:00:00-05:00");
    expect(formatInTimeZone(T("2026-03-08T13:00:00Z"), "America/New_York")).toBe("2026-03-08T09:00:00-04:00");
    expect(formatInTimeZone(T("2026-11-24T00:00:00Z"), "Asia/Kolkata")).toBe("2026-11-24T05:30:00+05:30");
  });
});

describe("buildWindows", () => {
  it("is the whole range when no working hours / weekend options are given", () => {
    const r = iv("2026-11-24T00:00Z", "2026-11-25T00:00Z");
    expect(buildWindows(r, { timeZone: "Asia/Tokyo" })).toEqual([r]);
  });

  it("builds daily working-hour windows, clipped to the range, skipping weekends", () => {
    // 2026-11-27 は金曜、28・29 は土日、30 は月曜
    const range = iv("2026-11-27T12:00:00+09:00", "2026-11-30T12:00:00+09:00");
    const windows = buildWindows(range, { start: "09:00", end: "18:00", skipWeekends: true, timeZone: "Asia/Tokyo" });
    expect(windows.map((w) => [formatInTimeZone(w.start, "Asia/Tokyo"), formatInTimeZone(w.end, "Asia/Tokyo")])).toEqual([
      ["2026-11-27T12:00:00+09:00", "2026-11-27T18:00:00+09:00"], // 開始が範囲で切られる
      ["2026-11-30T09:00:00+09:00", "2026-11-30T12:00:00+09:00"], // 終了が範囲で切られる
    ]);
  });

  it("keeps working hours in local time across a DST change", () => {
    const range = iv("2026-03-06T00:00:00-05:00", "2026-03-10T00:00:00-04:00");
    const windows = buildWindows(range, { start: "09:00", end: "17:00", timeZone: "America/New_York" });
    expect(isoUtc(windows)).toEqual([
      ["2026-03-06T14:00:00.000Z", "2026-03-06T22:00:00.000Z"],
      ["2026-03-07T14:00:00.000Z", "2026-03-07T22:00:00.000Z"],
      ["2026-03-08T13:00:00.000Z", "2026-03-08T21:00:00.000Z"],
      ["2026-03-09T13:00:00.000Z", "2026-03-09T21:00:00.000Z"],
    ]);
  });

  it("uses whole weekdays when only skipWeekends is set (a DST day is 23 hours)", () => {
    const range = iv("2026-03-06T00:00:00-05:00", "2026-03-10T00:00:00-04:00");
    const windows = buildWindows(range, { skipWeekends: true, timeZone: "America/New_York" });
    expect(isoUtc(windows)).toEqual([
      ["2026-03-06T05:00:00.000Z", "2026-03-07T05:00:00.000Z"],
      ["2026-03-09T04:00:00.000Z", "2026-03-10T04:00:00.000Z"],
    ]);
  });

  it("rejects end <= start and bad formats", () => {
    const r = iv("2026-11-24T00:00Z", "2026-11-25T00:00Z");
    expect(() => buildWindows(r, { start: "18:00", end: "09:00", timeZone: "Asia/Tokyo" })).toThrow(/later than/);
    expect(() => buildWindows(r, { start: "9:00", timeZone: "Asia/Tokyo" })).toThrow(/HH:MM/);
  });

  it("supports 24:00 as end of day", () => {
    const r = iv("2026-11-24T00:00:00+09:00", "2026-11-25T00:00:00+09:00");
    const w = buildWindows(r, { start: "20:00", end: "24:00", timeZone: "Asia/Tokyo" });
    expect(isoUtc(w)).toEqual([["2026-11-24T11:00:00.000Z", "2026-11-24T15:00:00.000Z"]]);
  });
});

// ============================================================
// ツールのハンドラー(Calendar API はモック)
// ============================================================

type FakeCalendarOpts = {
  events?: Array<Record<string, unknown>>;
  listTimeZone?: string;
  nextPageToken?: string;
  primaryTimeZone?: string;
  busy?: Array<{ start: string; end: string }>;
  calendarList?: Array<Record<string, unknown>>;
  fail?: Error;
};

function fakeCalendar(o: FakeCalendarOpts = {}) {
  const maybeFail = async <T>(v: T) => {
    if (o.fail) throw o.fail;
    return v;
  };
  return {
    calendarList: {
      list: vi.fn(async () => maybeFail({ data: { items: o.calendarList ?? [{ id: "primary-id", primary: true, selected: true }] } })),
    },
    calendars: {
      get: vi.fn(async () => maybeFail({ data: { timeZone: o.primaryTimeZone ?? "Asia/Tokyo" } })),
    },
    events: {
      list: vi.fn(async () =>
        maybeFail({
          data: {
            items: o.events ?? [],
            ...(o.listTimeZone && { timeZone: o.listTimeZone }),
            ...(o.nextPageToken && { nextPageToken: o.nextPageToken }),
          },
        }),
      ),
      get: vi.fn(async (p: { eventId: string }) =>
        maybeFail({ data: { id: p.eventId, summary: "S", description: "x".repeat(1000), htmlLink: "https://www.google.com/calendar/event?eid=abc" } }),
      ),
      insert: vi.fn(async (p: { requestBody: Record<string, unknown> }) => maybeFail({ data: { id: "new", ...p.requestBody } })),
      patch: vi.fn(async (p: { eventId: string; requestBody: Record<string, unknown> }) =>
        maybeFail({ data: { id: p.eventId, ...p.requestBody } }),
      ),
      delete: vi.fn(async () => maybeFail({ data: {} })),
    },
    freebusy: {
      query: vi.fn(async (p: { requestBody: { items: Array<{ id: string }> } }) =>
        maybeFail({
          data: {
            calendars: Object.fromEntries(p.requestBody.items.map((it, i) => [it.id, { busy: i === 0 ? (o.busy ?? []) : [] }])),
          },
        }),
      ),
    },
  };
}

function depsWith(accounts: Account[], cals: Record<string, ReturnType<typeof fakeCalendar>>, settings = defaultSettings()) {
  return makeDeps(accounts, {}, settings, { calendar: cals });
}

describe("calendar_list_events", () => {
  it("merges accounts soonest first, including all-day events in the calendar's time zone", async () => {
    const deps = depsWith([makeAccount("work"), makeAccount("home")], {
      work: fakeCalendar({
        listTimeZone: "Asia/Tokyo",
        events: [
          { id: "w1", summary: "standup", start: { dateTime: "2026-11-24T10:00:00+09:00" }, end: { dateTime: "2026-11-24T10:15:00+09:00" } },
          { id: "w2", summary: "review", start: { dateTime: "2026-11-25T15:00:00+09:00" }, end: { dateTime: "2026-11-25T16:00:00+09:00" } },
        ],
      }),
      home: fakeCalendar({
        listTimeZone: "Asia/Tokyo",
        events: [{ id: "h1", summary: "holiday", start: { date: "2026-11-24" }, end: { date: "2026-11-25" } }],
      }),
    });
    const res = await listEventsHandler(deps, { account: "all" });
    expect(res.results.map((r) => [r.account, r.id, r.allDay])).toEqual([
      ["home", "h1", true], // 2026-11-24 00:00 JST が最も早い
      ["work", "w1", false],
      ["work", "w2", false],
    ]);
    expect(res.errors).toEqual([]);
    expect(res.truncated).toBe(false);
  });

  it("asks the API for expanded, ordered events and limits the total", async () => {
    const work = fakeCalendar({
      events: [
        { id: "a", start: { dateTime: "2026-11-24T01:00:00Z" } },
        { id: "b", start: { dateTime: "2026-11-24T03:00:00Z" } },
      ],
      nextPageToken: "nx",
    });
    const home = fakeCalendar({ events: [{ id: "c", start: { dateTime: "2026-11-24T02:00:00Z" } }] });
    const res = await listEventsHandler(depsWith([makeAccount("work"), makeAccount("home")], { work, home }), {
      account: "all",
      pageSize: 2,
      query: "meet",
    });
    expect(res.results.map((r) => r.id)).toEqual(["a", "c"]);
    expect(res.truncated).toBe(true);
    expect(res.nextPageTokens).toEqual({ work: "nx" });
    expect(work.events.list).toHaveBeenCalledWith(
      expect.objectContaining({ calendarId: "primary", singleEvents: true, orderBy: "startTime", q: "meet", maxResults: 2 }),
      expect.anything(),
    );
  });

  it("returns partial results with errors, and marks an account expired on invalid_grant", async () => {
    const deps = depsWith([makeAccount("work"), makeAccount("old")], {
      work: fakeCalendar({ events: [{ id: "w", start: { dateTime: "2026-11-24T01:00:00Z" } }] }),
      old: fakeCalendar({ fail: googleError(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." }) }),
    });
    const res = await listEventsHandler(deps, { account: "all" });
    expect(res.results.map((r) => r.account)).toEqual(["work"]);
    expect(res.errors).toEqual([expect.objectContaining({ account: "old", reason: "token_expired" })]);
    expect(deps.statusChanges).toEqual([["old", "expired"]]);
  });

  it("rejects pageToken with several accounts and a reversed range", async () => {
    const deps = depsWith([makeAccount("a"), makeAccount("b")], { a: fakeCalendar(), b: fakeCalendar() });
    await expect(listEventsHandler(deps, { account: "all", pageToken: "x" })).rejects.toThrow(/single account/);
    await expect(
      listEventsHandler(deps, { account: "a", timeMin: "2026-11-25T00:00:00Z", timeMax: "2026-11-24T00:00:00Z" }),
    ).rejects.toThrow(/after timeMin/);
  });
});

describe("calendar_list_calendars / calendar_get_event", () => {
  it("lists calendars tagged with the account", async () => {
    const deps = depsWith([makeAccount("a")], {
      a: fakeCalendar({ calendarList: [{ id: "x@group.calendar.google.com", summary: "Lab", selected: true, accessRole: "reader" }] }),
    });
    const res = await listCalendarsHandler(deps, { account: "a" });
    expect(res.results).toEqual([
      { id: "x@group.calendar.google.com", summary: "Lab", primary: false, accessRole: "reader", selected: true, account: "a" },
    ]);
  });

  it("gets one event with the full description and an authuser link", async () => {
    const res = await getEventHandler(depsWith([makeAccount("a")], { a: fakeCalendar() }), { account: "a", eventId: "e1" });
    expect(res.account).toBe("a");
    expect(res.event.description).toHaveLength(1000);
    expect(res.event.htmlLink).toContain("authuser=a%40example.com");
  });

  it("does not allow 'all' for a single event", async () => {
    await expect(getEventHandler(depsWith([makeAccount("a")], { a: fakeCalendar() }), { account: "all", eventId: "e" })).rejects.toThrow(
      /one account/,
    );
  });
});

describe("calendar_find_free_time", () => {
  const base = { timeMin: "2026-11-24T09:00:00+09:00", timeMax: "2026-11-24T18:00:00+09:00" };

  it("combines busy times of all accounts", async () => {
    const deps = depsWith([makeAccount("work"), makeAccount("home")], {
      work: fakeCalendar({ busy: [{ start: "2026-11-24T10:00:00+09:00", end: "2026-11-24T12:00:00+09:00" }] }),
      home: fakeCalendar({ busy: [{ start: "2026-11-24T11:30:00+09:00", end: "2026-11-24T13:00:00+09:00" }] }),
    });
    const res = await findFreeTimeHandler(deps, { ...base, account: "all", durationMinutes: 60, includeBusy: true });
    expect(res.results).toEqual([
      { start: "2026-11-24T09:00:00+09:00", end: "2026-11-24T10:00:00+09:00", durationMinutes: 60 },
      { start: "2026-11-24T13:00:00+09:00", end: "2026-11-24T18:00:00+09:00", durationMinutes: 300 },
    ]);
    expect(res.accountsConsidered).toEqual(["work", "home"]);
    expect(res.timeZone).toBe("Asia/Tokyo");
    expect(res.timeZoneSource).toContain("work");
    expect(res.warnings).toEqual([]);
    expect(res.busy?.map((b) => b.account)).toEqual(["work", "home"]);
  });

  it("warns that failed accounts were ignored", async () => {
    const deps = depsWith([makeAccount("work"), makeAccount("lab")], {
      work: fakeCalendar(),
      lab: fakeCalendar({ fail: new Error("quota") }),
    });
    const res = await findFreeTimeHandler(deps, { ...base, account: "all" });
    expect(res.errors).toEqual([{ account: "lab", reason: "api_error", message: "quota" }]);
    expect(res.warnings[0]).toMatch(/WITHOUT these accounts.*lab/);
    expect(res.results).toHaveLength(1);
  });

  it("refuses to answer when every account failed (would look entirely free)", async () => {
    const deps = depsWith([makeAccount("a")], { a: fakeCalendar({ fail: new Error("down") }) });
    await expect(findFreeTimeHandler(deps, { ...base, account: "a" })).rejects.toThrow(/Could not read any calendar/);
  });

  it("applies working hours and weekends in the given time zone, and caps slots", async () => {
    const cal = fakeCalendar();
    const res = await findFreeTimeHandler(depsWith([makeAccount("a")], { a: cal }), {
      account: "a",
      timeMin: "2026-11-27T00:00:00+09:00",
      timeMax: "2026-12-01T00:00:00+09:00",
      workdayStart: "09:00",
      workdayEnd: "18:00",
      skipWeekends: true,
      timeZone: "Asia/Tokyo",
      maxSlots: 1,
    });
    expect(res.results).toEqual([{ start: "2026-11-27T09:00:00+09:00", end: "2026-11-27T18:00:00+09:00", durationMinutes: 540 }]);
    expect(res.truncated).toBe(true); // 月曜の枠が切られた
    expect(res.timeZoneSource).toBe("argument");
    expect(cal.calendars.get).not.toHaveBeenCalled(); // タイムゾーン指定時は問い合わせない
  });

  it('queries every selected calendar with calendars: "selected"', async () => {
    const cal = fakeCalendar({
      calendarList: [
        { id: "me@example.com", primary: true, selected: true },
        { id: "lab@group", selected: true },
        { id: "hidden@group", selected: false },
      ],
    });
    await findFreeTimeHandler(depsWith([makeAccount("a")], { a: cal }), { ...base, account: "a", calendars: "selected" });
    expect(cal.freebusy.query).toHaveBeenCalledWith(
      { requestBody: expect.objectContaining({ items: [{ id: "me@example.com" }, { id: "lab@group" }] }) },
      expect.anything(),
    );
  });

  it("validates the range", async () => {
    const deps = depsWith([makeAccount("a")], { a: fakeCalendar() });
    await expect(
      findFreeTimeHandler(deps, { account: "a", timeMin: base.timeMax, timeMax: base.timeMin }),
    ).rejects.toThrow(/after timeMin/);
    await expect(
      findFreeTimeHandler(deps, { account: "a", timeMin: "2026-01-01T00:00:00Z", timeMax: "2026-06-01T00:00:00Z" }),
    ).rejects.toThrow(/too long/);
  });

  it("falls back to Asia/Tokyo when no time zone is known", async () => {
    const cal = fakeCalendar();
    cal.calendars.get.mockRejectedValueOnce(new Error("no"));
    const res = await findFreeTimeHandler(depsWith([makeAccount("a")], { a: cal }), { ...base, account: "a" });
    expect(res.timeZone).toBe("Asia/Tokyo");
    expect(res.timeZoneSource).toBe("fallback");
  });
});

describe("calendar write tools", () => {
  it("creates an event without notifying attendees by default", async () => {
    const cal = fakeCalendar();
    const res = await createEventHandler(depsWith([writable("work")], { work: cal }), {
      account: "work",
      summary: "1on1",
      start: "2026-11-24T10:00:00+09:00",
      end: "2026-11-24T10:30:00+09:00",
      attendees: ["bob@example.com"],
    });
    expect(res.account).toBe("work");
    expect(res.event.attendees).toEqual([{ email: "bob@example.com" }]);
    expect(cal.events.insert).toHaveBeenCalledWith(
      expect.objectContaining({ calendarId: "primary", sendUpdates: "none" }),
      expect.anything(),
    );
    expect(cal.events.insert.mock.calls[0]![0]).not.toHaveProperty("conferenceDataVersion");
  });

  it("adds a Google Meet request when asked", async () => {
    const cal = fakeCalendar();
    await createEventHandler(depsWith([writable("work")], { work: cal }), {
      account: "work",
      summary: "call",
      start: "2026-11-24",
      end: "2026-11-25",
      addGoogleMeet: true,
      sendUpdates: "all",
    });
    const params = cal.events.insert.mock.calls[0]![0] as unknown as Record<string, unknown> & { requestBody: Record<string, any> };
    expect(params.conferenceDataVersion).toBe(1);
    expect(params.sendUpdates).toBe("all");
    expect(params.requestBody.start).toEqual({ date: "2026-11-24" });
    expect(params.requestBody.conferenceData.createRequest.conferenceSolutionKey).toEqual({ type: "hangoutsMeet" });
  });

  it("enforces write rules: explicit alias, no 'all', read-only accounts rejected", async () => {
    const accounts = [writable("work"), makeAccount("univ")]; // univ は読み取り専用
    const deps = depsWith(accounts, { work: fakeCalendar(), univ: fakeCalendar() }, defaultSettings({ defaultAccount: "work" }));
    const ev = { summary: "x", start: "2026-11-24T10:00:00Z", end: "2026-11-24T11:00:00Z" };
    await expect(createEventHandler(deps, { ...ev, account: "" })).rejects.toThrow(/required/);
    await expect(createEventHandler(deps, { ...ev, account: "all" })).rejects.toThrow(/single account/);
    await expect(createEventHandler(deps, { ...ev, account: "univ" })).rejects.toThrow(/read-only for calendar/);
  });

  it("validates times before calling the API", async () => {
    const cal = fakeCalendar();
    const deps = depsWith([writable("work")], { work: cal });
    const call = (start: string, end: string, extra: Record<string, unknown> = {}) =>
      createEventHandler(deps, { account: "work", summary: "x", start, end, ...extra });
    await expect(call("2026-11-24", "2026-11-24")).rejects.toThrow(/exclusive/);
    await expect(call("2026-11-24T10:00:00", "2026-11-24T11:00:00")).rejects.toThrow(/no UTC offset/);
    await expect(call("2026-11-24T10:00:00", "2026-11-24T11:00:00", { timeZone: "Asia/Tokyo" })).resolves.toBeDefined();
    await expect(call("2026-11-24", "2026-11-24T11:00:00Z")).rejects.toThrow(/both be dates/);
    await expect(call("2026-11-24T11:00:00Z", "2026-11-24T10:00:00Z")).rejects.toThrow(/after start/);
    await expect(createEventHandler(deps, { account: "work", start: "2026-11-24", end: "2026-11-25" })).rejects.toThrow(/required/);
    expect(cal.events.insert).toHaveBeenCalledTimes(1);
  });

  it("patches only the given fields", async () => {
    const cal = fakeCalendar();
    const deps = depsWith([writable("work")], { work: cal });
    await updateEventHandler(deps, { account: "work", eventId: "e1", location: "Room 2" });
    expect(cal.events.patch).toHaveBeenCalledWith(
      { calendarId: "primary", eventId: "e1", requestBody: { location: "Room 2" }, sendUpdates: "none" },
      expect.anything(),
    );
    await expect(updateEventHandler(deps, { account: "work", eventId: "e1" })).rejects.toThrow(/Nothing to update/);
    await expect(updateEventHandler(deps, { account: "work", eventId: "e1", start: "2026-11-24" })).rejects.toThrow(/together/);
  });

  it("deletes with the requested notification setting", async () => {
    const cal = fakeCalendar();
    const res = await deleteEventHandler(depsWith([writable("work")], { work: cal }), {
      account: "work",
      calendarId: "lab@group",
      eventId: "e1",
      sendUpdates: "all",
    });
    expect(res).toEqual({ account: "work", calendarId: "lab@group", eventId: "e1", deleted: true });
    expect(cal.events.delete).toHaveBeenCalledWith({ calendarId: "lab@group", eventId: "e1", sendUpdates: "all" }, expect.anything());
  });

  it("reports API failures with the account alias", async () => {
    const cal = fakeCalendar({ fail: googleError(404, { error: { code: 404, message: "Not Found", errors: [{ reason: "notFound" }] } }, "Not Found") });
    await expect(deleteEventHandler(depsWith([writable("work")], { work: cal }), { account: "work", eventId: "e" })).rejects.toThrow(
      /\[work\] api_error: Not Found/,
    );
  });
});
