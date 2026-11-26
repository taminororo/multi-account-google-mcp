import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { UserFacingError } from "../errors.js";
import {
  EventInputError,
  FALLBACK_TIME_ZONE,
  SEND_UPDATES,
  buildEventBody,
  buildWindows,
  createEvent,
  deleteEvent,
  eventStartMs,
  findFreeSlots,
  formatInTimeZone,
  getEvent,
  isValidTimeZone,
  listCalendars,
  listEvents,
  primaryTimeZone,
  queryBusy,
  selectedCalendarIds,
  updateEvent,
  type EventInput,
  type EventSummary,
  type Interval,
} from "../providers/google/calendar.js";
import { mergeByDate } from "../routing/merge.js";
import type { AccountError } from "../routing/types.js";
import {
  callAccounts,
  callOne,
  readMultiAccountArg,
  readSingleAccountArg,
  resolveMulti,
  resolveSingle,
  resolveWrite,
  runTool,
  writeAccountArg,
  type ToolDeps,
} from "./common.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** 空き時間検索で一度に調べる期間の上限。結果が長くなりすぎないよう、またAPIの負荷を抑えるため */
const MAX_FREE_TIME_RANGE_DAYS = 62;

// ---------- 共通の引数 ----------

const isoDateTime = z.iso.datetime({ offset: true });

const calendarIdArg = z
  .string()
  .min(1)
  .optional()
  .describe('Calendar id. Default "primary" (the account\'s main calendar). Get other ids from calendar_list_calendars.');

const timeZoneArg = z
  .string()
  .optional()
  .refine((tz) => tz === undefined || isValidTimeZone(tz), { message: "Unknown time zone. Use an IANA name such as Asia/Tokyo." })
  .describe("IANA time zone name, e.g. Asia/Tokyo.");

const sendUpdatesArg = z
  .enum(SEND_UPDATES)
  .optional()
  .describe(
    'Whether Google emails the attendees about this change. "none" (default): no emails. ' +
      '"all": email every attendee. "externalOnly": email only attendees outside your Google Workspace domain. ' +
      "Use \"all\" only when the user clearly wants invitations/notifications sent.",
  );

const eventFields = {
  summary: z.string().optional().describe("Event title."),
  start: z
    .string()
    .optional()
    .describe('Start: ISO 8601 date-time with offset (e.g. "2026-11-24T10:00:00+09:00") or a date "2026-11-24" for all-day.'),
  end: z
    .string()
    .optional()
    .describe(
      'End, same format as start. For all-day events the end date is exclusive: a one-day event on 2026-11-24 ends on "2026-11-25".',
    ),
  timeZone: timeZoneArg.describe(
    "IANA time zone for start/end (e.g. Asia/Tokyo). Required if start/end have no UTC offset. Also sets the event's display time zone.",
  ),
  description: z.string().optional().describe("Event description / notes."),
  location: z.string().optional().describe("Location."),
  attendees: z.array(z.email()).optional().describe("Attendee email addresses. On update this REPLACES the whole attendee list."),
  addGoogleMeet: z.boolean().optional().describe("Attach a new Google Meet link."),
};

function eventInputFrom(args: EventInput): EventInput {
  return {
    summary: args.summary,
    description: args.description,
    location: args.location,
    start: args.start,
    end: args.end,
    timeZone: args.timeZone,
    attendees: args.attendees,
    addGoogleMeet: args.addGoogleMeet,
  };
}

/** API を呼ぶ前に入力を確かめ、誤りを利用者向けのエラーにする */
function validateEventInput(input: EventInput, mode: "create" | "patch"): void {
  try {
    const body = buildEventBody(input, mode);
    if (mode === "patch" && Object.keys(body).length === 0) throw new EventInputError("Nothing to update.");
  } catch (err) {
    if (err instanceof EventInputError) throw new UserFacingError(err.message);
    throw err;
  }
}

// ---------- calendar_list_calendars ----------

export const listCalendarsInput = { account: readMultiAccountArg };
const ListCalendarsArgs = z.object(listCalendarsInput);

export async function listCalendarsHandler(deps: ToolDeps, args: z.infer<typeof ListCalendarsArgs>) {
  const accounts = resolveMulti(deps, args.account);
  const { ok, errors } = await callAccounts(deps, accounts, (acc, signal) => listCalendars(deps.calendarFor(acc), signal));
  const results = ok.flatMap(({ account, value }) => value.map((c) => ({ ...c, account })));
  return { results, errors, truncated: false };
}

// ---------- calendar_list_events ----------

export const listEventsInput = {
  account: readMultiAccountArg,
  calendarId: calendarIdArg,
  timeMin: isoDateTime.optional().describe("Lower bound (inclusive) for event end time, ISO 8601 with offset. Default: now."),
  timeMax: isoDateTime.optional().describe("Upper bound (exclusive) for event start time, ISO 8601 with offset."),
  query: z.string().optional().describe("Free-text search over summary, description, location, attendees."),
  pageSize: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("Maximum number of events to return in total (across all targeted accounts). Default 25, max 100."),
  pageToken: z.string().optional().describe("Page token from nextPageTokens. Only valid with a single account alias."),
  timeZone: timeZoneArg.describe("Time zone used in the response (and for ordering all-day events). Default: each calendar's own."),
};
const ListEventsArgs = z.object(listEventsInput);

export async function listEventsHandler(deps: ToolDeps, args: z.infer<typeof ListEventsArgs>) {
  const accounts = resolveMulti(deps, args.account);
  if (args.pageToken && accounts.length > 1) {
    throw new UserFacingError("pageToken can only be used with a single account alias.");
  }
  if (args.timeMin && args.timeMax && Date.parse(args.timeMax) <= Date.parse(args.timeMin)) {
    throw new UserFacingError("timeMax must be after timeMin.");
  }
  const pageSize = args.pageSize ?? 25;
  const timeMin = args.timeMin ?? new Date().toISOString();

  const { ok, errors } = await callAccounts(deps, accounts, (acc, signal) =>
    listEvents(
      deps.calendarFor(acc),
      acc.email,
      {
        calendarId: args.calendarId ?? "primary",
        timeMin,
        timeMax: args.timeMax,
        query: args.query,
        pageSize,
        pageToken: args.pageToken,
        timeZone: args.timeZone,
      },
      signal,
    ),
  );

  // 終日予定の「その日の 00:00」はカレンダーのタイムゾーンで決まるので、並べ替えの基準時刻を先に計算しておく
  const sortKey = new Map<EventSummary, number | undefined>();
  for (const { value } of ok) {
    const tz = args.timeZone ?? value.timeZone ?? FALLBACK_TIME_ZONE;
    for (const ev of value.events) sortKey.set(ev, eventStartMs(ev.start, tz));
  }

  const { results, truncated } = mergeByDate(
    ok.map(({ account, value }) => ({ account, items: value.events, hasMore: Boolean(value.nextPageToken) })),
    (ev) => sortKey.get(ev),
    { perAccount: pageSize, total: pageSize },
    { order: "asc" },
  );

  const nextPageTokens: Record<string, string> = {};
  for (const { account, value } of ok) if (value.nextPageToken) nextPageTokens[account] = value.nextPageToken;
  return { results, errors, truncated, nextPageTokens };
}

// ---------- calendar_get_event ----------

export const getEventInput = {
  account: readSingleAccountArg,
  calendarId: calendarIdArg,
  eventId: z.string().min(1).describe("Event id (from calendar_list_events)."),
};
const GetEventArgs = z.object(getEventInput);

export async function getEventHandler(deps: ToolDeps, args: z.infer<typeof GetEventArgs>) {
  const account = resolveSingle(deps, args.account);
  const event = await callOne(deps, account, (acc, signal) =>
    getEvent(deps.calendarFor(acc), acc.email, args.calendarId ?? "primary", args.eventId, signal),
  );
  return { account: account.alias, event };
}

// ---------- calendar_find_free_time ----------

const hhmm = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/, "Use HH:MM (24-hour), e.g. 09:00");

export const findFreeTimeInput = {
  account: readMultiAccountArg,
  timeMin: isoDateTime.describe("Start of the search range, ISO 8601 with offset."),
  timeMax: isoDateTime.describe(`End of the search range, ISO 8601 with offset. At most ${MAX_FREE_TIME_RANGE_DAYS} days after timeMin.`),
  durationMinutes: z.number().int().min(5).max(1440).optional().describe("Minimum length of a free slot in minutes. Default 30."),
  workdayStart: hhmm.optional().describe('Only search from this local time each day, e.g. "09:00".'),
  workdayEnd: hhmm.optional().describe('Only search until this local time each day, e.g. "18:00". Must be later than workdayStart.'),
  skipWeekends: z.boolean().optional().describe("Skip Saturdays and Sundays (in timeZone). Default false."),
  timeZone: timeZoneArg.describe(
    `Time zone for working hours, weekends and the returned times. Default: the primary calendar time zone of the first account that responds, else ${FALLBACK_TIME_ZONE}.`,
  ),
  calendars: z
    .enum(["primary", "selected"])
    .optional()
    .describe('"primary" (default): only each account\'s main calendar. "selected": every calendar shown (checked) in Google Calendar.'),
  maxSlots: z.number().int().min(1).max(200).optional().describe("Maximum number of slots to return. Default 50."),
  includeBusy: z.boolean().optional().describe("Also return the busy intervals per account. Default false."),
};
const FindFreeTimeArgs = z.object(findFreeTimeInput);

export async function findFreeTimeHandler(deps: ToolDeps, args: z.infer<typeof FindFreeTimeArgs>) {
  const accounts = resolveMulti(deps, args.account);
  const range: Interval = { start: Date.parse(args.timeMin), end: Date.parse(args.timeMax) };
  if (range.end <= range.start) throw new UserFacingError("timeMax must be after timeMin.");
  if (range.end - range.start > MAX_FREE_TIME_RANGE_DAYS * DAY) {
    throw new UserFacingError(`The range is too long. Search at most ${MAX_FREE_TIME_RANGE_DAYS} days at a time.`);
  }
  const durationMinutes = args.durationMinutes ?? 30;
  const maxSlots = args.maxSlots ?? 50;

  const { ok, errors } = await callAccounts(deps, accounts, async (acc, signal) => {
    const cal = deps.calendarFor(acc);
    const calendarIds = args.calendars === "selected" ? await selectedCalendarIds(cal, signal) : ["primary"];
    // タイムゾーンは表示と勤務時間の解釈に使うだけなので、取れなくてもアカウント全体は失敗にしない
    const timeZone = args.timeZone ? undefined : await primaryTimeZone(cal, signal).catch(() => undefined);
    const busy = await queryBusy(cal, { timeMin: args.timeMin, timeMax: args.timeMax, calendarIds }, signal);
    return { ...busy, timeZone };
  });

  if (ok.length === 0) {
    // 全アカウント失敗のときに「全部空いている」と返すと誤った判断を招くので、エラーにする
    const detail = errors.map((e) => `${e.account}: ${e.reason} (${e.message})`).join("; ");
    throw new UserFacingError(`Could not read any calendar, so free time cannot be computed. ${detail}`);
  }

  let timeZone = FALLBACK_TIME_ZONE;
  let timeZoneSource = "fallback";
  if (args.timeZone) {
    timeZone = args.timeZone;
    timeZoneSource = "argument";
  } else {
    const fromAccount = ok.find((o) => o.value.timeZone && isValidTimeZone(o.value.timeZone));
    if (fromAccount?.value.timeZone) {
      timeZone = fromAccount.value.timeZone;
      timeZoneSource = `primary calendar of '${fromAccount.account}'`;
    }
  }

  let windows: Interval[];
  try {
    windows = buildWindows(range, {
      start: args.workdayStart,
      end: args.workdayEnd,
      skipWeekends: args.skipWeekends,
      timeZone,
    });
  } catch (err) {
    throw new UserFacingError(err instanceof Error ? err.message : String(err));
  }

  const allBusy = ok.flatMap((o) => o.value.busy);
  const slots = findFreeSlots(windows, allBusy, durationMinutes * MINUTE);
  const truncated = slots.length > maxSlots;

  const warnings: string[] = [];
  if (errors.length > 0) {
    warnings.push(
      `Free time was computed WITHOUT these accounts (they failed): ${errors.map((e) => e.account).join(", ")}. ` +
        "They may be busy during the returned slots.",
    );
  }
  for (const o of ok) {
    for (const ce of o.value.calendarErrors) {
      warnings.push(`[${o.account}] calendar '${ce.calendarId}' was ignored (${ce.reason}).`);
    }
    if (o.value.skippedCalendars > 0) {
      warnings.push(`[${o.account}] ${o.value.skippedCalendars} calendar(s) were not checked (limit 50 per account).`);
    }
  }

  return {
    results: slots.slice(0, maxSlots).map((s) => ({
      start: formatInTimeZone(s.start, timeZone),
      end: formatInTimeZone(s.end, timeZone),
      durationMinutes: Math.round((s.end - s.start) / MINUTE),
    })),
    /** 空き時間は複数アカウントを合わせた結果なので、項目ごとではなく、考慮したアカウントをまとめて示す */
    accountsConsidered: ok.map((o) => o.account),
    errors: errors satisfies AccountError[],
    truncated,
    timeZone,
    timeZoneSource,
    warnings,
    ...(args.includeBusy && {
      busy: ok.flatMap((o) =>
        o.value.busy
          .slice()
          .sort((a, b) => a.start - b.start)
          .map((b) => ({ account: o.account, start: formatInTimeZone(b.start, timeZone), end: formatInTimeZone(b.end, timeZone) })),
      ),
    }),
  };
}

// ---------- calendar_create_event / update / delete ----------

export const createEventInput = {
  account: writeAccountArg,
  calendarId: calendarIdArg,
  ...eventFields,
  sendUpdates: sendUpdatesArg,
};
const CreateEventArgs = z.object(createEventInput);

export async function createEventHandler(deps: ToolDeps, args: z.infer<typeof CreateEventArgs>) {
  const account = resolveWrite(deps, args.account, "calendar");
  const input = eventInputFrom(args);
  validateEventInput(input, "create");
  const event = await callOne(deps, account, (acc, signal) =>
    createEvent(deps.calendarFor(acc), acc.email, args.calendarId ?? "primary", input, args.sendUpdates ?? "none", signal),
  );
  return { account: account.alias, event };
}

export const updateEventInput = {
  account: writeAccountArg,
  calendarId: calendarIdArg,
  eventId: z.string().min(1).describe("Event id to update."),
  ...eventFields,
  sendUpdates: sendUpdatesArg,
};
const UpdateEventArgs = z.object(updateEventInput);

export async function updateEventHandler(deps: ToolDeps, args: z.infer<typeof UpdateEventArgs>) {
  const account = resolveWrite(deps, args.account, "calendar");
  const input = eventInputFrom(args);
  validateEventInput(input, "patch");
  const event = await callOne(deps, account, (acc, signal) =>
    updateEvent(
      deps.calendarFor(acc),
      acc.email,
      args.calendarId ?? "primary",
      args.eventId,
      input,
      args.sendUpdates ?? "none",
      signal,
    ),
  );
  return { account: account.alias, event };
}

export const deleteEventInput = {
  account: writeAccountArg,
  calendarId: calendarIdArg,
  eventId: z.string().min(1).describe("Event id to delete."),
  sendUpdates: sendUpdatesArg,
};
const DeleteEventArgs = z.object(deleteEventInput);

export async function deleteEventHandler(deps: ToolDeps, args: z.infer<typeof DeleteEventArgs>) {
  const account = resolveWrite(deps, args.account, "calendar");
  const calendarId = args.calendarId ?? "primary";
  await callOne(deps, account, (acc, signal) =>
    deleteEvent(deps.calendarFor(acc), calendarId, args.eventId, args.sendUpdates ?? "none", signal),
  );
  return { account: account.alias, calendarId, eventId: args.eventId, deleted: true };
}

// ---------- registration ----------

export function registerCalendarTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "calendar_list_calendars",
    {
      title: "List calendars",
      description:
        "Lists the calendars of one or more accounts (id, name, primary, access role, time zone, selected). " +
        'Call list_accounts first. account="all" or "group:<name>" lists calendars of several accounts; each item carries "account".',
      inputSchema: listCalendarsInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => runTool("calendar_list_calendars", () => listCalendarsHandler(deps, args)),
  );

  server.registerTool(
    "calendar_list_events",
    {
      title: "List calendar events (multi-account)",
      description:
        "Lists events (recurring events expanded) from one or more accounts, soonest first. Call list_accounts first. " +
        'Pass account="all" or "group:<name>" to merge several accounts\' calendars; every event carries the "account" it belongs to. ' +
        'Failures in some accounts are reported in "errors" without failing the whole call.',
      inputSchema: listEventsInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => runTool("calendar_list_events", () => listEventsHandler(deps, args)),
  );

  server.registerTool(
    "calendar_get_event",
    {
      title: "Get a calendar event",
      description: 'Retrieves one event in full. Pass the "account" and "calendarId" that came with the event in calendar_list_events.',
      inputSchema: getEventInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => runTool("calendar_get_event", () => getEventHandler(deps, args)),
  );

  server.registerTool(
    "calendar_find_free_time",
    {
      title: "Find free time across accounts",
      description:
        "Finds time slots when ALL targeted accounts are free (busy times of every account are combined). " +
        'Use account="all" to consider every calendar you have. Optionally restrict to working hours and skip weekends. ' +
        'If some accounts fail, they are listed in "errors" and "warnings": the slots then ignore those accounts. ' +
        "Returned times are ISO 8601 with offset in the reported timeZone.",
      inputSchema: findFreeTimeInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => runTool("calendar_find_free_time", () => findFreeTimeHandler(deps, args)),
  );

  server.registerTool(
    "calendar_create_event",
    {
      title: "Create a calendar event",
      description:
        "Creates an event in one account's calendar. `account` is required (single alias). " +
        'Attendees are NOT emailed unless sendUpdates is "all" or "externalOnly".',
      inputSchema: createEventInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => runTool("calendar_create_event", () => createEventHandler(deps, args)),
  );

  server.registerTool(
    "calendar_update_event",
    {
      title: "Update a calendar event",
      description:
        "Changes only the given fields of an event. `account` is required (single alias). " +
        "attendees replaces the whole list. Attendees are not emailed unless sendUpdates says so.",
      inputSchema: updateEventInput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (args) => runTool("calendar_update_event", () => updateEventHandler(deps, args)),
  );

  server.registerTool(
    "calendar_delete_event",
    {
      title: "Delete a calendar event",
      description:
        "Deletes an event from one account's calendar. `account` is required (single alias). " +
        "Attendees are not notified unless sendUpdates says so.",
      inputSchema: deleteEventInput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (args) => runTool("calendar_delete_event", () => deleteEventHandler(deps, args)),
  );
}
