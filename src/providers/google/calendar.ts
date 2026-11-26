import { randomUUID } from "node:crypto";
import type { calendar_v3 } from "googleapis";

/**
 * Google Calendar まわり。前半は空き時間の計算(純粋関数。Google API に依存しない)、
 * 後半は Calendar API の呼び出しと、結果をツール向けの形に整える処理。
 *
 * 時刻はすべて UTC のエポックミリ秒で扱い、「現地の何時」が必要な所だけ Intl でタイムゾーン変換する。
 * Date のローカルタイム系メソッド(getHours など)はサーバーの TZ に依存するので使わない。
 */

// ============================================================
// 空き時間の計算
// ============================================================

export type Interval = { start: number; end: number };

const MINUTE = 60_000;

/** 重なる区間・接している区間をまとめ、開始順に並べる。長さ0以下の区間は捨てる */
export function mergeIntervals(intervals: Interval[]): Interval[] {
  const sorted = intervals.filter((i) => i.end > i.start).sort((a, b) => a.start - b.start);
  const out: Interval[] = [];
  for (const cur of sorted) {
    const last = out.at(-1);
    if (last && cur.start <= last.end) last.end = Math.max(last.end, cur.end);
    else out.push({ ...cur });
  }
  return out;
}

/** window から busy(マージ済みでなくてよい)を引いた残りの区間 */
export function subtractIntervals(window: Interval, busy: Interval[]): Interval[] {
  const free: Interval[] = [];
  let cursor = window.start;
  for (const b of mergeIntervals(busy)) {
    if (b.end <= cursor) continue;
    if (b.start >= window.end) break;
    if (b.start > cursor) free.push({ start: cursor, end: Math.min(b.start, window.end) });
    cursor = Math.max(cursor, b.end);
    if (cursor >= window.end) break;
  }
  if (cursor < window.end) free.push({ start: cursor, end: window.end });
  return free;
}

// ---------- タイムゾーン ----------

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatterCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatterCache.set(timeZone, f);
  }
  return f;
}

/** IANA タイムゾーン名として使えるか("Asia/Tokyo" など) */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

type LocalParts = { year: number; month: number; day: number; hour: number; minute: number; second: number };

function localParts(ms: number, timeZone: string): LocalParts {
  const parts: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(new Date(ms))) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return {
    year: parts.year!,
    month: parts.month!,
    day: parts.day!,
    hour: parts.hour! % 24,
    minute: parts.minute!,
    second: parts.second!,
  };
}

/** その瞬間の、UTC からのずれ(ミリ秒)。例: Asia/Tokyo なら +9時間 */
export function timeZoneOffsetMs(ms: number, timeZone: string): number {
  const p = localParts(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * 現地の日時(壁時計の時刻)を UTC のエポックミリ秒にする。
 * DST の切り替わりでずれが変わる日でも正しくなるよう、求めた時刻でずれを測り直す。
 * 存在しない時刻(夏時間開始で飛ばされる 2:30 など)は、切り替わり後の近い時刻になる。
 */
export function zonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const g1 = wall - timeZoneOffsetMs(wall, timeZone);
  const g2 = wall - timeZoneOffsetMs(g1, timeZone);
  const matches = (ms: number) => {
    const p = localParts(ms, timeZone);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) === wall;
  };
  // 通常は g2 が正解。DST の切り替わり直後で g2 がずれるときは g1 を試す
  if (matches(g2)) return g2;
  if (matches(g1)) return g1;
  // どちらも合わない = その現地時刻は存在しない(夏時間開始で飛ばされた)。遅い方 = 切り替わり後の時刻を返す
  return Math.max(g1, g2);
}

/** タイムゾーン付きの ISO 8601 文字列(例: 2026-11-24T09:00:00+09:00) */
export function formatInTimeZone(ms: number, timeZone: string): string {
  const p = localParts(ms, timeZone);
  const offsetMin = Math.round(timeZoneOffsetMs(ms, timeZone) / MINUTE);
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return (
    `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

// ---------- 勤務時間の枠 ----------

export type WorkingHours = {
  /** "HH:MM"(24時間表記) */
  start?: string | undefined;
  end?: string | undefined;
  skipWeekends?: boolean | undefined;
  timeZone: string;
};

export function parseHHMM(value: string): { hour: number; minute: number } {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!m) throw new Error(`Invalid time '${value}'. Use HH:MM (24-hour), e.g. 09:00.`);
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

/**
 * range の中で、空きを探してよい枠を作る。
 * - 勤務時間も週末除外も指定しなければ、range 全体が1つの枠
 * - 勤務時間を指定すると、現地の日ごとに [開始, 終了) の枠を作る(日をまたぐ勤務時間には対応しない)
 * - 週末除外だけなら、平日の 00:00〜翌 00:00 を枠にする
 */
export function buildWindows(range: Interval, wh: WorkingHours): Interval[] {
  if (range.end <= range.start) return [];
  if (!wh.start && !wh.end && !wh.skipWeekends) return [{ ...range }];

  const start = parseHHMM(wh.start ?? "00:00");
  const endSpec = wh.end ?? "24:00";
  const end = endSpec === "24:00" ? { hour: 24, minute: 0 } : parseHHMM(endSpec);
  if (end.hour * 60 + end.minute <= start.hour * 60 + start.minute) {
    throw new Error("workdayEnd must be later than workdayStart (overnight working hours are not supported).");
  }

  const windows: Interval[] = [];
  // range の開始日(現地)から1日ずつ進める。日付の足し算は UTC の暦で行う(タイムゾーンに依存しない)
  const first = localParts(range.start, wh.timeZone);
  for (let i = 0; ; i++) {
    const date = new Date(Date.UTC(first.year, first.month - 1, first.day + i));
    const y = date.getUTCFullYear();
    const mo = date.getUTCMonth() + 1;
    const d = date.getUTCDate();
    const dayStart = zonedTimeToUtc(y, mo, d, start.hour, start.minute, wh.timeZone);
    if (dayStart >= range.end) break;
    const weekday = date.getUTCDay(); // 0 = 日曜, 6 = 土曜(暦の日付から決まる)
    if (wh.skipWeekends && (weekday === 0 || weekday === 6)) continue;

    const dayEnd =
      end.hour === 24
        ? zonedTimeToUtc(y, mo, d + 1, 0, 0, wh.timeZone)
        : zonedTimeToUtc(y, mo, d, end.hour, end.minute, wh.timeZone);
    const s = Math.max(dayStart, range.start);
    const e = Math.min(dayEnd, range.end);
    if (e > s) windows.push({ start: s, end: e });
    if (i > 400) break; // 念のための安全弁(range の長さはツール側でも制限している)
  }
  return windows;
}

/** 各枠から busy を引き、minDurationMs 以上の空きだけを返す */
export function findFreeSlots(windows: Interval[], busy: Interval[], minDurationMs: number): Interval[] {
  const merged = mergeIntervals(busy);
  return windows.flatMap((w) => subtractIntervals(w, merged)).filter((s) => s.end - s.start >= minDurationMs);
}

// ============================================================
// Calendar API
// ============================================================

/** タイムゾーンが分からないときの既定値。ツールの説明文にも書いている */
export const FALLBACK_TIME_ZONE = "Asia/Tokyo";
/** 一覧で返す説明文の上限文字数(詳細は calendar_get_event で取る) */
const LIST_DESCRIPTION_CHARS = 500;
/** freebusy.query が1回で受け付けるカレンダー数の上限 */
const FREEBUSY_MAX_CALENDARS = 50;

export const SEND_UPDATES = ["none", "all", "externalOnly"] as const;
export type SendUpdates = (typeof SEND_UPDATES)[number];

export type EventTime = { dateTime?: string; date?: string; timeZone?: string };

export type EventAttendee = {
  email: string;
  responseStatus?: string;
  optional?: boolean;
  organizer?: boolean;
  self?: boolean;
};

export type EventSummary = {
  id: string;
  calendarId: string;
  summary?: string;
  description?: string;
  location?: string;
  start: EventTime;
  end: EventTime;
  allDay: boolean;
  status?: string;
  htmlLink?: string;
  organizer?: string;
  attendees?: EventAttendee[];
  meetLink?: string;
  recurringEventId?: string;
};

export type CalendarSummary = {
  id: string;
  summary?: string;
  description?: string;
  primary: boolean;
  accessRole?: string;
  timeZone?: string;
  selected: boolean;
};

/**
 * Google カレンダーのリンクにアカウントを指定する。
 * 複数アカウントでログインしているブラウザで、別アカウントのカレンダーが開くのを防ぐ
 */
export function withAuthUser(link: string, email: string): string {
  try {
    const url = new URL(link);
    url.searchParams.set("authuser", email);
    return url.toString();
  } catch {
    return link;
  }
}

function toEventTime(t: calendar_v3.Schema$EventDateTime | undefined): EventTime {
  return {
    ...(t?.dateTime && { dateTime: t.dateTime }),
    ...(t?.date && { date: t.date }),
    ...(t?.timeZone && { timeZone: t.timeZone }),
  };
}

export function toEventSummary(
  ev: calendar_v3.Schema$Event,
  calendarId: string,
  email: string,
  opts: { maxDescriptionChars?: number } = {},
): EventSummary {
  const max = opts.maxDescriptionChars;
  const description =
    ev.description && max !== undefined && ev.description.length > max
      ? `${ev.description.slice(0, max)}…[truncated]`
      : ev.description;
  const meetLink =
    ev.hangoutLink ?? ev.conferenceData?.entryPoints?.find((e) => e.entryPointType === "video")?.uri ?? undefined;
  const attendees = (ev.attendees ?? [])
    .filter((a): a is calendar_v3.Schema$EventAttendee & { email: string } => Boolean(a.email))
    .map((a) => ({
      email: a.email,
      ...(a.responseStatus && { responseStatus: a.responseStatus }),
      ...(a.optional && { optional: true }),
      ...(a.organizer && { organizer: true }),
      ...(a.self && { self: true }),
    }));
  return {
    id: ev.id ?? "",
    calendarId,
    ...(ev.summary && { summary: ev.summary }),
    ...(description && { description }),
    ...(ev.location && { location: ev.location }),
    start: toEventTime(ev.start),
    end: toEventTime(ev.end),
    allDay: Boolean(ev.start?.date && !ev.start?.dateTime),
    ...(ev.status && { status: ev.status }),
    ...(ev.htmlLink && { htmlLink: withAuthUser(ev.htmlLink, email) }),
    ...(ev.organizer?.email && { organizer: ev.organizer.email }),
    ...(attendees.length > 0 && { attendees }),
    ...(meetLink && { meetLink }),
    ...(ev.recurringEventId && { recurringEventId: ev.recurringEventId }),
  };
}

/**
 * 予定の開始時刻(エポックミリ秒)。終日予定は、その日の 00:00(timeZone の現地時刻)とする。
 * 複数アカウントの予定を時刻順に並べるのに使う。
 */
export function eventStartMs(start: EventTime, timeZone: string): number | undefined {
  if (start.dateTime) {
    const ms = Date.parse(start.dateTime);
    return Number.isFinite(ms) ? ms : undefined;
  }
  if (start.date) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(start.date);
    if (!m) return undefined;
    return zonedTimeToUtc(Number(m[1]), Number(m[2]), Number(m[3]), 0, 0, start.timeZone ?? timeZone);
  }
  return undefined;
}

export async function listCalendars(cal: calendar_v3.Calendar, signal?: AbortSignal): Promise<CalendarSummary[]> {
  const out: CalendarSummary[] = [];
  let pageToken: string | undefined;
  // カレンダーの数は通常少ないので全ページ取る(念のため10ページで打ち切る)
  for (let page = 0; page < 10; page++) {
    const res = await cal.calendarList.list({ maxResults: 250, pageToken }, { signal });
    for (const c of res.data.items ?? []) {
      if (!c.id) continue;
      out.push({
        id: c.id,
        ...(c.summaryOverride || c.summary ? { summary: (c.summaryOverride ?? c.summary)! } : {}),
        ...(c.description && { description: c.description }),
        primary: Boolean(c.primary),
        ...(c.accessRole && { accessRole: c.accessRole }),
        ...(c.timeZone && { timeZone: c.timeZone }),
        selected: Boolean(c.selected),
      });
    }
    pageToken = res.data.nextPageToken ?? undefined;
    if (!pageToken) break;
  }
  return out;
}

export type ListEventsParams = {
  calendarId: string;
  timeMin: string;
  timeMax?: string | undefined;
  query?: string | undefined;
  pageSize: number;
  pageToken?: string | undefined;
  timeZone?: string | undefined;
};

export async function listEvents(
  cal: calendar_v3.Calendar,
  email: string,
  params: ListEventsParams,
  signal?: AbortSignal,
): Promise<{ events: EventSummary[]; nextPageToken?: string; timeZone?: string }> {
  const res = await cal.events.list(
    {
      calendarId: params.calendarId,
      timeMin: params.timeMin,
      timeMax: params.timeMax,
      q: params.query,
      maxResults: params.pageSize,
      pageToken: params.pageToken,
      timeZone: params.timeZone,
      // 繰り返し予定を個々の回に展開し、開始時刻順に並べる
      singleEvents: true,
      orderBy: "startTime",
    },
    { signal },
  );
  const events = (res.data.items ?? []).map((ev) =>
    toEventSummary(ev, params.calendarId, email, { maxDescriptionChars: LIST_DESCRIPTION_CHARS }),
  );
  const nextPageToken = res.data.nextPageToken ?? undefined;
  const timeZone = res.data.timeZone ?? undefined;
  return { events, ...(nextPageToken && { nextPageToken }), ...(timeZone && { timeZone }) };
}

export async function getEvent(
  cal: calendar_v3.Calendar,
  email: string,
  calendarId: string,
  eventId: string,
  signal?: AbortSignal,
): Promise<EventSummary> {
  const res = await cal.events.get({ calendarId, eventId }, { signal });
  return toEventSummary(res.data, calendarId, email);
}

/** アカウントのメインカレンダーのタイムゾーン */
export async function primaryTimeZone(cal: calendar_v3.Calendar, signal?: AbortSignal): Promise<string | undefined> {
  const res = await cal.calendars.get({ calendarId: "primary" }, { signal });
  return res.data.timeZone ?? undefined;
}

/** カレンダー一覧で「表示」にしているカレンダー(と primary)の ID */
export async function selectedCalendarIds(cal: calendar_v3.Calendar, signal?: AbortSignal): Promise<string[]> {
  const calendars = await listCalendars(cal, signal);
  const ids = calendars.filter((c) => c.selected || c.primary).map((c) => c.id);
  return ids.length > 0 ? ids : ["primary"];
}

export type BusyResult = {
  busy: Interval[];
  /** 個別のカレンダーで取得に失敗したもの(権限がない、存在しない等) */
  calendarErrors: Array<{ calendarId: string; reason: string }>;
  /** 上限を超えて問い合わせなかったカレンダーの数 */
  skippedCalendars: number;
};

export async function queryBusy(
  cal: calendar_v3.Calendar,
  params: { timeMin: string; timeMax: string; calendarIds: string[] },
  signal?: AbortSignal,
): Promise<BusyResult> {
  const ids = params.calendarIds.slice(0, FREEBUSY_MAX_CALENDARS);
  const res = await cal.freebusy.query(
    { requestBody: { timeMin: params.timeMin, timeMax: params.timeMax, items: ids.map((id) => ({ id })) } },
    { signal },
  );
  const busy: Interval[] = [];
  const calendarErrors: BusyResult["calendarErrors"] = [];
  for (const [calendarId, info] of Object.entries(res.data.calendars ?? {})) {
    for (const e of info.errors ?? []) calendarErrors.push({ calendarId, reason: e.reason ?? "unknown" });
    for (const b of info.busy ?? []) {
      const start = Date.parse(b.start ?? "");
      const end = Date.parse(b.end ?? "");
      if (Number.isFinite(start) && Number.isFinite(end)) busy.push({ start, end });
    }
  }
  return { busy, calendarErrors, skippedCalendars: params.calendarIds.length - ids.length };
}

// ---------- 予定の作成・更新・削除 ----------

export type EventInput = {
  summary?: string | undefined;
  description?: string | undefined;
  location?: string | undefined;
  /** "2026-11-24T10:00:00+09:00"(日時)または "2026-11-24"(終日) */
  start?: string | undefined;
  end?: string | undefined;
  timeZone?: string | undefined;
  attendees?: string[] | undefined;
  addGoogleMeet?: boolean | undefined;
};

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const HAS_OFFSET = /(Z|[+-]\d{2}:\d{2})$/i;

/** 入力の誤りは呼び出し側で利用者向けのエラーにする */
export class EventInputError extends Error {
  override name = "EventInputError";
}

export function toApiEventTime(value: string, timeZone: string | undefined): calendar_v3.Schema$EventDateTime {
  if (DATE_ONLY.test(value)) return { date: value };
  if (!Number.isFinite(Date.parse(value))) {
    throw new EventInputError(`Invalid date/time '${value}'. Use ISO 8601 like 2026-11-24T10:00:00+09:00, or 2026-11-24 for all-day.`);
  }
  if (!HAS_OFFSET.test(value) && !timeZone) {
    throw new EventInputError(`'${value}' has no UTC offset. Add one (e.g. +09:00) or pass timeZone.`);
  }
  return { dateTime: value, ...(timeZone && { timeZone }) };
}

/**
 * ツールの入力を Calendar API の Event に変換する。
 * mode "create" では summary / start / end が必須。"patch" では渡されたものだけを変える。
 */
export function buildEventBody(input: EventInput, mode: "create" | "patch"): calendar_v3.Schema$Event {
  if (mode === "create" && (!input.summary || !input.start || !input.end)) {
    throw new EventInputError("summary, start and end are required to create an event.");
  }
  if ((input.start === undefined) !== (input.end === undefined)) {
    throw new EventInputError("start and end must be given together.");
  }
  if (input.timeZone && !isValidTimeZone(input.timeZone)) {
    throw new EventInputError(`Unknown time zone '${input.timeZone}'. Use an IANA name such as Asia/Tokyo.`);
  }

  const body: calendar_v3.Schema$Event = {};
  if (input.summary !== undefined) body.summary = input.summary;
  if (input.description !== undefined) body.description = input.description;
  if (input.location !== undefined) body.location = input.location;
  if (input.start !== undefined && input.end !== undefined) {
    const start = toApiEventTime(input.start, input.timeZone);
    const end = toApiEventTime(input.end, input.timeZone);
    if (Boolean(start.date) !== Boolean(end.date)) {
      throw new EventInputError("start and end must both be dates (all-day) or both be date-times.");
    }
    // 終日予定の end は「最終日の翌日」(Google の仕様で end は含まない)。日付文字列は辞書順で比較できる
    const ordered = start.date
      ? end.date! > start.date
      : Date.parse(end.dateTime!) > Date.parse(start.dateTime!);
    if (!ordered) {
      throw new EventInputError(
        start.date
          ? "For all-day events, end is exclusive: use the day after the last day (e.g. start 2026-11-24, end 2026-11-25)."
          : "end must be after start.",
      );
    }
    body.start = start;
    body.end = end;
  }
  if (input.attendees !== undefined) body.attendees = input.attendees.map((email) => ({ email }));
  if (input.addGoogleMeet) {
    body.conferenceData = {
      createRequest: { requestId: randomUUID(), conferenceSolutionKey: { type: "hangoutsMeet" } },
    };
  }
  return body;
}

export async function createEvent(
  cal: calendar_v3.Calendar,
  email: string,
  calendarId: string,
  input: EventInput,
  sendUpdates: SendUpdates,
  signal?: AbortSignal,
): Promise<EventSummary> {
  const requestBody = buildEventBody(input, "create");
  const res = await cal.events.insert(
    { calendarId, requestBody, sendUpdates, ...(input.addGoogleMeet && { conferenceDataVersion: 1 }) },
    { signal },
  );
  return toEventSummary(res.data, calendarId, email);
}

export async function updateEvent(
  cal: calendar_v3.Calendar,
  email: string,
  calendarId: string,
  eventId: string,
  input: EventInput,
  sendUpdates: SendUpdates,
  signal?: AbortSignal,
): Promise<EventSummary> {
  const requestBody = buildEventBody(input, "patch");
  if (Object.keys(requestBody).length === 0) throw new EventInputError("Nothing to update.");
  const res = await cal.events.patch(
    { calendarId, eventId, requestBody, sendUpdates, ...(input.addGoogleMeet && { conferenceDataVersion: 1 }) },
    { signal },
  );
  return toEventSummary(res.data, calendarId, email);
}

export async function deleteEvent(
  cal: calendar_v3.Calendar,
  calendarId: string,
  eventId: string,
  sendUpdates: SendUpdates,
  signal?: AbortSignal,
): Promise<void> {
  await cal.events.delete({ calendarId, eventId, sendUpdates }, { signal });
}
