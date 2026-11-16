import { createId } from "@open-workspace/core/module";
import type { Database } from "@open-workspace/core/module";
import {
  and,
  asc,
  count,
  eq,
  gte,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";

import {
  formatRecurrenceRule,
  MAX_CALENDARS,
  parseRecurrenceRule,
} from "../shared/calendar";
import type {
  CalendarAttendee,
  CalendarEditScope,
  CalendarEventStatus,
  CalendarTransparency,
} from "../shared/calendar";
import { parseIcs } from "./ics";
import type { IcsSkip } from "./ics";
import {
  busyIntervals,
  countOccurrencesBefore,
  expandOccurrences,
  formatIcsUtc,
} from "./recurrence";
import type { ExpandedOccurrence } from "./recurrence";
import { calendars, events } from "./schema";
import type {
  CalendarEventRecord,
  CalendarRecord,
  NewCalendarEvent,
} from "./schema";

/**
 * A person's calendars and events in D1. Every query is scoped to
 * `userId`, so nothing here reaches another person's rows; multi-row
 * changes go in one D1 batch, which runs as a transaction.
 */

const DEFAULT_CALENDAR_COLOR = "#2563eb";

export type CalendarEventFields = {
  title: string;
  description: string;
  location: string;
  startsAt: number;
  endsAt: number;
  timeZone: string;
  allDay: boolean;
  status: CalendarEventStatus;
  transparency: CalendarTransparency;
  rrule: string | null;
  reminders: number[];
  attendees: CalendarAttendee[];
};

export type CreateEventInput = Partial<CalendarEventFields> &
  Pick<CalendarEventFields, "title" | "startsAt" | "endsAt" | "timeZone"> & {
    calendarId?: string;
  };

export type UpdateEventInput = Partial<CalendarEventFields> & {
  calendarId?: string;
  scope?: CalendarEditScope;
  occurrenceStart?: number;
};

export type Failure = { ok: false; status: 400 | 404 | 409; message: string };

export type Result<T> = { ok: true; value: T } | Failure;

const eventNotFound: Failure = {
  ok: false,
  status: 404,
  message: "Event not found",
};

export const calendarNotFound: Failure = {
  ok: false,
  status: 404,
  message: "Calendar not found",
};

const badRequest = (message: string): Failure => ({
  ok: false,
  status: 400,
  message,
});

export function calendarView(calendar: CalendarRecord) {
  return {
    id: calendar.id,
    name: calendar.name,
    color: calendar.color,
    visible: calendar.visible,
    /** Whether a feed URL works; the URL itself is shown once, when it is made. */
    hasFeed: calendar.feedTokenHash !== null,
  };
}

export const newEventUid = () => `${crypto.randomUUID()}@openworkspace`;

/** The person's calendars, oldest first; a first visit makes "Personal". */
export async function listCalendars(db: Database, userId: string) {
  const own = () =>
    db
      .select()
      .from(calendars)
      .where(eq(calendars.userId, userId))
      .orderBy(asc(calendars.createdAt), asc(calendars.id));

  const rows = await own();

  if (rows.length) return rows;
  // Two first visits at once still make one: the insert checks in SQL.
  await db.run(sql`
    INSERT INTO calendar_calendars (id, user_id, name, color, created_at)
    SELECT ${createId("cal")}, ${userId}, 'Personal', ${DEFAULT_CALENDAR_COLOR}, ${Date.now()}
    WHERE NOT EXISTS (SELECT 1 FROM calendar_calendars WHERE user_id = ${userId})`);

  return own();
}

export async function ownCalendar(
  db: Database,
  userId: string,
  calendarId: string
) {
  const [row] = await db
    .select()
    .from(calendars)
    .where(and(eq(calendars.id, calendarId), eq(calendars.userId, userId)));

  return row;
}

export async function createCalendar(
  db: Database,
  userId: string,
  input: { name: string; color: string }
): Promise<Result<CalendarRecord>> {
  const [held] = await db
    .select({ total: count() })
    .from(calendars)
    .where(eq(calendars.userId, userId));

  // ponytail: two creates at once can pass this at 49; a cap, not a quota.
  if ((held?.total ?? 0) >= MAX_CALENDARS) {
    return badRequest(`You can have at most ${MAX_CALENDARS} calendars`);
  }

  const [row] = await db
    .insert(calendars)
    .values({ id: createId("cal"), userId, ...input, createdAt: Date.now() })
    .returning();

  return row ? { ok: true, value: row } : badRequest("Could not create it");
}

/** Rows that can produce an occurrence inside `[from, to)`. */
export function rowsOverlapping(
  db: Database,
  userId: string,
  from: number,
  to: number,
  calendarId?: string
) {
  return db
    .select()
    .from(events)
    .where(
      and(
        eq(events.userId, userId),
        calendarId ? eq(events.calendarId, calendarId) : undefined,
        or(
          isNotNull(events.rrule),
          isNotNull(events.recurrenceId),
          and(
            sql`${events.startsAt} < ${to}`,
            sql`max(${events.endsAt}, ${events.startsAt} + 1) > ${from}`
          )
        )
      )
    );
}

/** What the API shows of one occurrence. */
function occurrenceView(
  { row, startsAt, endsAt, occurrenceStart }: ExpandedOccurrence,
  masters: Map<string, CalendarEventRecord>
) {
  const partOfSeries = Boolean(row.rrule) || row.recurrenceId !== null;
  const seriesRow = row.recurrenceId === null ? row : masters.get(row.uid);

  return {
    /** The row to pass back for changes: the series master or an override. */
    eventId: row.id,
    seriesId: partOfSeries ? (seriesRow?.id ?? null) : null,
    calendarId: row.calendarId,
    uid: row.uid,
    occurrenceStart: partOfSeries ? occurrenceStart : null,
    title: row.title,
    description: row.description,
    location: row.location,
    startsAt,
    endsAt,
    timeZone: row.timeZone,
    allDay: row.allDay,
    status: row.status,
    transparency: row.transparency,
    rrule: seriesRow?.rrule ?? null,
    reminders: row.reminders,
    organizer: row.organizer,
    attendees: row.attendees,
  };
}

export type CalendarOccurrence = ReturnType<typeof occurrenceView>;

export async function listOccurrences(
  db: Database,
  userId: string,
  range: { from: number; to: number; calendarId?: string }
) {
  const rows = await rowsOverlapping(
    db,
    userId,
    range.from,
    range.to,
    range.calendarId
  );

  const masters = new Map(
    rows.flatMap((row) => (row.recurrenceId === null ? [[row.uid, row]] : []))
  );

  return expandOccurrences(rows, range.from, range.to).map((occurrence) =>
    occurrenceView(occurrence, masters)
  );
}

/** The person's merged busy time in `[from, to)`, leaving out `exceptEventId`. */
export async function freeBusy(
  db: Database,
  userId: string,
  range: { from: number; to: number },
  exceptEventId?: string
) {
  const rows = await rowsOverlapping(db, userId, range.from, range.to);

  return busyIntervals(
    rows.filter((row) => row.id !== exceptEventId),
    range.from,
    range.to
  );
}

export async function getEvent(db: Database, userId: string, eventId: string) {
  const [row] = await db
    .select()
    .from(events)
    .where(and(eq(events.id, eventId), eq(events.userId, userId)));

  return row;
}

async function master(db: Database, userId: string, uid: string) {
  const [row] = await db
    .select()
    .from(events)
    .where(
      and(
        eq(events.userId, userId),
        eq(events.uid, uid),
        isNull(events.recurrenceId)
      )
    );

  return row;
}

async function firstCalendarId(db: Database, userId: string) {
  const [first] = await listCalendars(db, userId);

  return first?.id ?? null;
}

/** The new row for an event; the caller inserts it (alone or in a batch). */
export function newEvent(
  userId: string,
  input: CreateEventInput & { calendarId: string }
) {
  const now = Date.now();

  return {
    description: "",
    location: "",
    allDay: false,
    status: "confirmed",
    transparency: "busy",
    rrule: null,
    reminders: [],
    attendees: [],
    ...input,
    id: createId("evt"),
    userId,
    uid: newEventUid(),
    recurrenceId: null,
    sequence: 0,
    exdates: [],
    organizer: null,
    createdAt: now,
    updatedAt: now,
  } satisfies NewCalendarEvent;
}

export async function createEvent(
  db: Database,
  userId: string,
  input: CreateEventInput
): Promise<Result<CalendarEventRecord>> {
  const calendarId = input.calendarId ?? (await firstCalendarId(db, userId));

  if (!calendarId || !(await ownCalendar(db, userId, calendarId))) {
    return calendarNotFound;
  }

  const [row] = await db
    .insert(events)
    .values(newEvent(userId, { ...input, calendarId }))
    .returning();

  return row ? { ok: true, value: row } : badRequest("Could not create it");
}

/**
 * Ends a series just before `at`: UNTIL replaces COUNT, and the number of
 * occurrences left is what a continuation keeps.
 */
function truncateRule(series: CalendarEventRecord, at: number) {
  const parsed = parseRecurrenceRule(series.rrule ?? "");

  if ("error" in parsed) return null;
  const before = countOccurrencesBefore(series, at);
  const { count: total, until: _until, ...rest } = parsed.rule;

  return {
    rrule: formatRecurrenceRule({ ...rest, until: formatIcsUtc(at - 1000) }),
    remaining: total === undefined ? undefined : Math.max(1, total - before),
    rule: parsed.rule,
  };
}

const overridesOf = (userId: string, uid: string) =>
  and(
    eq(events.userId, userId),
    eq(events.uid, uid),
    isNotNull(events.recurrenceId)
  );

/** "This and following": end the old series and start a new one at `at`. */
async function splitSeries(
  db: Database,
  series: CalendarEventRecord,
  at: number,
  fields: Partial<CalendarEventFields> & {
    calendarId?: string;
    startsAt: number;
    endsAt: number;
  }
): Promise<Result<CalendarEventRecord>> {
  const truncated = truncateRule(series, at);

  if (!truncated) return badRequest("The series has an invalid rule");
  const now = Date.now();
  const shift = fields.startsAt - at;
  const { calendarId, ...eventFields } = fields;

  const continued = formatRecurrenceRule({
    ...truncated.rule,
    until: undefined,
    count: truncated.remaining,
  });

  const [inserted] = await db.batch([
    db
      .insert(events)
      .values({
        ...series,
        ...eventFields,
        id: createId("evt"),
        calendarId: calendarId ?? series.calendarId,
        uid: newEventUid(),
        rrule: fields.rrule === undefined ? continued : fields.rrule,
        exdates:
          fields.rrule === undefined
            ? series.exdates
                .filter((value) => value >= at)
                .map((value) => value + shift)
            : [],
        sequence: 0,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
    db
      .delete(events)
      .where(
        and(
          overridesOf(series.userId, series.uid),
          gte(events.recurrenceId, at)
        )
      ),
    db
      .update(events)
      .set({
        rrule: truncated.rrule,
        exdates: series.exdates.filter((value) => value < at),
        sequence: series.sequence + 1,
        updatedAt: now,
      })
      .where(eq(events.id, series.id)),
  ]);

  const [row] = inserted;

  return row ? { ok: true, value: row } : badRequest("Could not split it");
}

/** A single event, or an override edited by itself. */
async function updateRow(
  db: Database,
  row: CalendarEventRecord,
  fields: Partial<CalendarEventFields>,
  calendarId: string | undefined
): Promise<Result<CalendarEventRecord>> {
  const [updated] = await db
    .update(events)
    .set({
      ...fields,
      // An override stays in its series' calendar.
      calendarId: row.recurrenceId === null ? calendarId : undefined,
      rrule: row.recurrenceId === null ? fields.rrule : null,
      sequence: row.sequence + 1,
      updatedAt: Date.now(),
    })
    .where(eq(events.id, row.id))
    .returning();

  return updated ? { ok: true, value: updated } : eventNotFound;
}

/** A new override for one occurrence of `series`, or the existing one changed. */
async function overrideOccurrence(
  db: Database,
  series: CalendarEventRecord,
  occurrenceStart: number,
  fields: Partial<CalendarEventFields>
): Promise<Result<CalendarEventRecord>> {
  const [existing] = await db
    .select()
    .from(events)
    .where(
      and(
        overridesOf(series.userId, series.uid),
        eq(events.recurrenceId, occurrenceStart)
      )
    );

  if (existing) return updateRow(db, existing, fields, undefined);
  const now = Date.now();
  const duration = series.endsAt - series.startsAt;
  const startsAt = fields.startsAt ?? occurrenceStart;

  const [override] = await db
    .insert(events)
    .values({
      ...series,
      ...fields,
      id: createId("evt"),
      recurrenceId: occurrenceStart,
      startsAt,
      endsAt: fields.endsAt ?? startsAt + duration,
      rrule: null,
      exdates: [],
      sequence: series.sequence + 1,
      createdAt: now,
      updatedAt: now,
    })
    .returning();

  return override ? { ok: true, value: override } : eventNotFound;
}

/**
 * Applies an edit. For an occurrence of a series, `scope` picks between an
 * override of that occurrence, splitting the series at it, or editing the
 * series. Time changes on "all" are applied as a shift relative to the
 * edited occurrence, so the series' exceptions keep matching.
 */
export async function updateEvent(
  db: Database,
  userId: string,
  eventId: string,
  input: UpdateEventInput
): Promise<Result<CalendarEventRecord>> {
  const {
    scope = "all",
    occurrenceStart: requestedStart,
    calendarId,
    ...fields
  } = input;

  const row = await getEvent(db, userId, eventId);

  if (!row) return eventNotFound;

  if (
    calendarId !== undefined &&
    !(await ownCalendar(db, userId, calendarId))
  ) {
    return calendarNotFound;
  }

  const series =
    row.recurrenceId === null ? row : await master(db, userId, row.uid);

  if (!series) return eventNotFound;

  if (!series.rrule || (row.recurrenceId !== null && scope === "this")) {
    return updateRow(db, row, fields, calendarId);
  }

  const occurrenceStart = row.recurrenceId ?? requestedStart;

  if (scope === "all") {
    return updateSeries(
      db,
      { series, row, occurrenceStart },
      fields,
      calendarId
    );
  }

  if (occurrenceStart === undefined) {
    return badRequest("occurrenceStart is required to change one occurrence");
  }

  if (scope === "this") {
    return overrideOccurrence(db, series, occurrenceStart, fields);
  }

  if (occurrenceStart <= series.startsAt) {
    return updateSeries(
      db,
      { series, row, occurrenceStart },
      fields,
      calendarId
    );
  }

  const { shift, duration } = seriesChange(
    { series, row, occurrenceStart },
    fields
  );

  return splitSeries(db, series, occurrenceStart, {
    ...fields,
    calendarId,
    startsAt: occurrenceStart + shift,
    endsAt: occurrenceStart + shift + duration,
  });
}

type SeriesTarget = {
  series: CalendarEventRecord;
  /** The row the edit came from: the master, or one of its overrides. */
  row: CalendarEventRecord;
  occurrenceStart: number | undefined;
};

/**
 * Times arrive as the edited occurrence's new times; this turns them into
 * a shift and a duration for the series. An override is shown at its own
 * (possibly moved) time, so that is what the edit is relative to.
 */
function seriesChange(
  { series, row, occurrenceStart }: SeriesTarget,
  fields: Partial<CalendarEventFields>
) {
  const seriesDuration = series.endsAt - series.startsAt;

  const shownStart =
    row.recurrenceId === null
      ? (occurrenceStart ?? series.startsAt)
      : row.startsAt;

  const shownDuration =
    row.recurrenceId === null ? seriesDuration : row.endsAt - row.startsAt;

  const newStart = fields.startsAt ?? shownStart;

  const newDuration =
    fields.endsAt === undefined ? shownDuration : fields.endsAt - newStart;

  return {
    shift: newStart - shownStart,
    duration: Math.max(0, seriesDuration + newDuration - shownDuration),
  };
}

async function updateSeries(
  db: Database,
  target: SeriesTarget,
  fields: Partial<CalendarEventFields>,
  calendarId: string | undefined
): Promise<Result<CalendarEventRecord>> {
  const { series } = target;
  const { shift, duration } = seriesChange(target, fields);

  const ruleChanged =
    fields.rrule !== undefined && fields.rrule !== series.rrule;

  const overrides = await db
    .select({ id: events.id, recurrenceId: events.recurrenceId })
    .from(events)
    .where(overridesOf(series.userId, series.uid));

  const now = Date.now();

  const moveOverrides = shift
    ? overrides.map((override) =>
        db
          .update(events)
          .set({ recurrenceId: (override.recurrenceId ?? 0) + shift })
          .where(eq(events.id, override.id))
      )
    : [];

  const [updated] = await db.batch([
    db
      .update(events)
      .set({
        ...fields,
        startsAt: series.startsAt + shift,
        endsAt: series.startsAt + shift + duration,
        exdates: ruleChanged
          ? []
          : series.exdates.map((value) => value + shift),
        sequence: series.sequence + 1,
        updatedAt: now,
      })
      .where(eq(events.id, series.id))
      .returning(),
    // A new rule makes new occurrences; the old exceptions no longer apply.
    ...(ruleChanged
      ? [db.delete(events).where(overridesOf(series.userId, series.uid))]
      : moveOverrides),
    ...(calendarId
      ? [
          db
            .update(events)
            .set({ calendarId })
            .where(
              and(eq(events.userId, series.userId), eq(events.uid, series.uid))
            ),
        ]
      : []),
  ]);

  const [row] = updated;

  return row ? { ok: true, value: row } : eventNotFound;
}

export async function deleteEvent(
  db: Database,
  userId: string,
  eventId: string,
  input: { scope?: CalendarEditScope; occurrenceStart?: number }
): Promise<Result<true>> {
  const row = await getEvent(db, userId, eventId);

  if (!row) return eventNotFound;

  const series =
    row.recurrenceId === null ? row : await master(db, userId, row.uid);

  const scope = input.scope ?? "all";
  const occurrenceStart = row.recurrenceId ?? input.occurrenceStart;
  const now = Date.now();

  const whole =
    !series?.rrule ||
    scope === "all" ||
    (scope === "following" &&
      occurrenceStart !== undefined &&
      occurrenceStart <= series.startsAt);

  if (whole) {
    await db
      .delete(events)
      .where(and(eq(events.userId, userId), eq(events.uid, row.uid)));

    return { ok: true, value: true };
  }

  if (occurrenceStart === undefined) {
    return badRequest("occurrenceStart is required to delete one occurrence");
  }

  if (scope === "this") {
    await db.batch([
      db
        .delete(events)
        .where(
          and(
            overridesOf(userId, series.uid),
            eq(events.recurrenceId, occurrenceStart)
          )
        ),
      db
        .update(events)
        .set({
          exdates: [...new Set([...series.exdates, occurrenceStart])],
          sequence: series.sequence + 1,
          updatedAt: now,
        })
        .where(eq(events.id, series.id)),
    ]);

    return { ok: true, value: true };
  }

  const truncated = truncateRule(series, occurrenceStart);

  if (!truncated) return badRequest("The series has an invalid rule");
  await db.batch([
    db
      .delete(events)
      .where(
        and(
          overridesOf(userId, series.uid),
          gte(events.recurrenceId, occurrenceStart)
        )
      ),
    db
      .update(events)
      .set({
        rrule: truncated.rrule,
        exdates: series.exdates.filter((value) => value < occurrenceStart),
        sequence: series.sequence + 1,
        updatedAt: now,
      })
      .where(eq(events.id, series.id)),
  ]);

  return { ok: true, value: true };
}

/**
 * Statements per D1 batch on import. Each event is its own insert: D1
 * binds at most 100 parameters per statement, about four events' worth.
 */
const IMPORT_BATCH = 100;

/**
 * Imports the VEVENTs of an .ics file into a calendar. Events whose UID the
 * person already has are skipped, so importing a file twice is harmless.
 */
export async function importIcs(
  db: Database,
  calendar: CalendarRecord,
  text: string,
  floatingZone: string
) {
  const parsed = parseIcs(text, floatingZone);
  const skipped: IcsSkip[] = [...parsed.skipped];

  const existing = await db
    .select({
      uid: events.uid,
      recurrenceId: events.recurrenceId,
      calendarId: events.calendarId,
      rrule: events.rrule,
    })
    .from(events)
    .where(eq(events.userId, calendar.userId));

  const key = (uid: string, recurrenceId: number | null) =>
    `${uid}\n${recurrenceId ?? ""}`;

  const taken = new Set(existing.map((row) => key(row.uid, row.recurrenceId)));

  const seriesIn = new Set(
    existing.flatMap((row) =>
      row.recurrenceId === null && row.rrule && row.calendarId === calendar.id
        ? [row.uid]
        : []
    )
  );

  const now = Date.now();
  const rows: NewCalendarEvent[] = [];

  const ordered = parsed.events.toSorted(
    (a, b) => Number(a.recurrenceId !== null) - Number(b.recurrenceId !== null)
  );

  for (const event of ordered) {
    const skip = (reason: string) =>
      skipped.push({ uid: event.uid, title: event.title, reason });

    if (taken.has(key(event.uid, event.recurrenceId))) {
      skip(
        event.recurrenceId === null
          ? "An event with this UID already exists"
          : "This occurrence override already exists"
      );
    } else if (event.recurrenceId !== null && !seriesIn.has(event.uid)) {
      skip("Occurrence override without its series");
    } else {
      taken.add(key(event.uid, event.recurrenceId));

      if (event.recurrenceId === null && event.rrule) seriesIn.add(event.uid);
      rows.push({
        ...event,
        id: createId("evt"),
        userId: calendar.userId,
        calendarId: calendar.id,
        rrule: event.recurrenceId === null ? event.rrule : null,
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  for (let index = 0; index < rows.length; index += IMPORT_BATCH) {
    const [first, ...rest] = rows
      .slice(index, index + IMPORT_BATCH)
      .map((row) => db.insert(events).values(row));

    // oxlint-disable-next-line eslint/no-await-in-loop -- batches in order, so overrides land after their series
    if (first) await db.batch([first, ...rest]);
  }

  return { imported: rows.length, skipped };
}

/** Every row of a calendar, for its feed or export. */
export function calendarRows(db: Database, calendar: CalendarRecord) {
  return db
    .select()
    .from(events)
    .where(
      and(
        eq(events.userId, calendar.userId),
        eq(events.calendarId, calendar.id)
      )
    );
}
