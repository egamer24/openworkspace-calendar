import {
  createId,
  deferWebhookTask,
  hashToken,
  queueWebhookEvent,
  randomToken,
  users,
} from "@open-workspace/core/module";
import type { Database } from "@open-workspace/core/module";
import { and, asc, count, eq, gt, gte, lt } from "drizzle-orm";

import {
  computeSlots,
  isValidBookingHandle,
  MAX_BOOKING_TYPES,
} from "../shared/booking";
import { localDateKey, zonedToUtc } from "../shared/calendar";
import {
  BOOKING_CANCELLED_EVENT,
  BOOKING_CREATED_EVENT,
} from "../shared/module";
import { freeBusy, listCalendars, newEvent } from "./events";
import type { Failure, Result } from "./events";
import { bookingHandles, bookings, bookingTypes, events } from "./schema";
import type { BookingRecord, BookingTypeRecord } from "./schema";

/**
 * Booking pages: a person's handle, their booking types, the free slots a
 * guest sees, and booking, moving and cancelling, which re-check the slot
 * in the same D1 statement that writes it.
 */

const MINUTE = 60_000;
const DAY = 86_400_000;

/** Bookings are forgotten this long after they end (their events stay). */
export const BOOKING_RETENTION_DAYS = 30;

const typeNotFound: Failure = {
  ok: false,
  status: 404,
  message: "Booking type not found",
};

const slugTaken: Failure = {
  ok: false,
  status: 409,
  message: "Another booking type of yours uses this link",
};

const slotTaken: Failure = {
  ok: false,
  status: 409,
  message: "That time is no longer available",
};

export type BookingTypeInput = Partial<
  Omit<BookingTypeRecord, "id" | "userId" | "createdAt" | "updatedAt">
>;

/** What guests may see of a booking type: no calendars or rules. */
export function publicBookingType(type: BookingTypeRecord) {
  return {
    slug: type.slug,
    name: type.name,
    description: type.description,
    location: type.location,
    durationMinutes: type.durationMinutes,
    maxDaysAhead: type.maxDaysAhead,
    collectNotes: type.collectNotes,
  };
}

function handleBase(name: string) {
  return name
    .normalize("NFKD")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "")
    .slice(0, 30);
}

async function storedHandle(db: Database, userId: string) {
  const [row] = await db
    .select({ handle: bookingHandles.handle })
    .from(bookingHandles)
    .where(eq(bookingHandles.userId, userId));

  return row?.handle;
}

/** The person's handle, made from their name on first use. */
export async function ensureBookingHandle(
  db: Database,
  user: { id: string; name: string }
) {
  const current = await storedHandle(db, user.id);

  if (current) return current;
  const base = handleBase(user.name);

  const suffix = () =>
    randomToken(4)
      .toLowerCase()
      .replaceAll(/[^a-z0-9]/gu, "");

  const candidates = [
    base,
    ...Array.from({ length: 4 }, () => `${base || "user"}-${suffix()}`),
  ].filter(isValidBookingHandle);

  for (const handle of candidates) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- the next candidate only when this one is taken
    await db
      .insert(bookingHandles)
      .values({ userId: user.id, handle, createdAt: Date.now() })
      .onConflictDoNothing();
    // oxlint-disable-next-line eslint/no-await-in-loop -- as above
    const stored = await storedHandle(db, user.id);

    if (stored) return stored;
  }

  throw new Error("Could not find a free booking page address");
}

/** Sets a handle; false if someone else has it. */
export async function setBookingHandle(
  db: Database,
  userId: string,
  handle: string
) {
  const [taken] = await db
    .select({ userId: bookingHandles.userId })
    .from(bookingHandles)
    .where(eq(bookingHandles.handle, handle));

  if (taken && taken.userId !== userId) return false;

  const [row] = await db
    .insert(bookingHandles)
    .values({ userId, handle, createdAt: Date.now() })
    .onConflictDoUpdate({ target: bookingHandles.userId, set: { handle } })
    .returning()
    .catch(() => []);

  return Boolean(row);
}

/** The active person behind a public handle. */
export async function hostByHandle(db: Database, handle: string) {
  const [row] = await db
    .select({ id: users.id, name: users.name })
    .from(bookingHandles)
    .innerJoin(users, eq(bookingHandles.userId, users.id))
    .where(and(eq(bookingHandles.handle, handle), eq(users.status, "active")));

  return row;
}

/** The person's booking types, with two disabled starters on first use. */
export async function listBookingTypes(
  db: Database,
  userId: string,
  seedTimeZone: string
) {
  const own = () =>
    db
      .select()
      .from(bookingTypes)
      .where(eq(bookingTypes.userId, userId))
      .orderBy(asc(bookingTypes.createdAt), asc(bookingTypes.slug));

  const rows = await own();

  if (rows.length || (await storedHandle(db, userId))) return rows;
  const now = Date.now();

  const weeklyHours = (["MO", "TU", "WE", "TH", "FR"] as const).map((day) => ({
    day,
    start: 9 * 60,
    end: 17 * 60,
  }));

  await db
    .insert(bookingTypes)
    .values(
      [15, 30].map((minutes) => ({
        id: createId("bkt"),
        userId,
        slug: `${minutes}min`,
        name: `${minutes} minute meeting`,
        durationMinutes: minutes,
        slotIntervalMinutes: minutes,
        timeZone: seedTimeZone,
        weeklyHours,
        minimumNoticeMinutes: 4 * 60,
        createdAt: now + minutes,
        updatedAt: now,
      }))
    )
    .onConflictDoNothing();

  return own();
}

async function typeBySlug(db: Database, userId: string, slug: string) {
  const [row] = await db
    .select()
    .from(bookingTypes)
    .where(and(eq(bookingTypes.userId, userId), eq(bookingTypes.slug, slug)));

  return row;
}

export async function enabledType(db: Database, userId: string, slug: string) {
  const type = await typeBySlug(db, userId, slug);

  return type?.enabled ? type : undefined;
}

export function enabledTypes(db: Database, userId: string) {
  return db
    .select()
    .from(bookingTypes)
    .where(and(eq(bookingTypes.userId, userId), eq(bookingTypes.enabled, true)))
    .orderBy(asc(bookingTypes.createdAt), asc(bookingTypes.slug));
}

export async function createBookingType(
  db: Database,
  userId: string,
  input: BookingTypeInput &
    Pick<BookingTypeRecord, "slug" | "name" | "durationMinutes" | "timeZone">
): Promise<Result<BookingTypeRecord>> {
  const [held] = await db
    .select({ total: count() })
    .from(bookingTypes)
    .where(eq(bookingTypes.userId, userId));

  if ((held?.total ?? 0) >= MAX_BOOKING_TYPES) {
    return {
      ok: false,
      status: 400,
      message: `You can have at most ${MAX_BOOKING_TYPES} booking types`,
    };
  }

  if (await typeBySlug(db, userId, input.slug)) return slugTaken;
  const now = Date.now();

  const [row] = await db
    .insert(bookingTypes)
    .values({
      slotIntervalMinutes: input.durationMinutes,
      ...input,
      id: createId("bkt"),
      userId,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .returning();

  return row ? { ok: true, value: row } : slugTaken;
}

export async function updateBookingType(
  db: Database,
  userId: string,
  id: string,
  patch: BookingTypeInput
): Promise<Result<BookingTypeRecord>> {
  const existing = patch.slug
    ? await typeBySlug(db, userId, patch.slug)
    : undefined;

  if (existing && existing.id !== id) return slugTaken;

  const [row] = await db
    .update(bookingTypes)
    .set({ ...patch, updatedAt: Date.now() })
    .where(and(eq(bookingTypes.id, id), eq(bookingTypes.userId, userId)))
    .returning();

  return row ? { ok: true, value: row } : typeNotFound;
}

/** Bookings already made keep their calendar events. */
export async function deleteBookingType(
  db: Database,
  userId: string,
  id: string
) {
  const deleted = await db
    .delete(bookingTypes)
    .where(and(eq(bookingTypes.id, id), eq(bookingTypes.userId, userId)))
    .returning({ id: bookingTypes.id });

  return deleted.length > 0;
}

/** UTC bounds of the host's local day around `at`, for the daily cap. */
function hostDay(at: number, timeZone: string) {
  const [year = 0, month = 1, day = 1] = localDateKey(at, timeZone)
    .split("-")
    .map(Number);

  const midnight = (offset: number) =>
    zonedToUtc(
      { year, month, day: day + offset, hour: 0, minute: 0, second: 0 },
      timeZone
    );

  return { from: midnight(0), to: midnight(1) };
}

/**
 * Free slot starts of `type` in `[from, to)`: nothing about the host's
 * events leaves here. `exclude` is a booking being moved, whose own event
 * and place in the daily cap don't count.
 */
export async function slotsFor(
  db: Database,
  type: BookingTypeRecord,
  range: { from: number; to: number },
  exclude?: BookingRecord
) {
  const duration = type.durationMinutes * MINUTE;
  const before = type.bufferBeforeMinutes * MINUTE;
  const after = type.bufferAfterMinutes * MINUTE;

  const [busy, booked] = await Promise.all([
    freeBusy(
      db,
      type.userId,
      { from: range.from - before - duration, to: range.to + duration + after },
      exclude?.eventId
    ),
    db
      .select({ id: bookings.id, startsAt: bookings.startsAt })
      .from(bookings)
      .where(
        and(
          eq(bookings.bookingTypeId, type.id),
          gte(bookings.startsAt, range.from - 2 * DAY),
          lt(bookings.startsAt, range.to + 2 * DAY)
        )
      ),
  ]);

  return computeSlots({
    rules: type,
    busy,
    bookedStarts: booked
      .filter((row) => row.id !== exclude?.id)
      .map((row) => row.startsAt),
    now: Date.now(),
    from: range.from,
    to: range.to,
  });
}

/**
 * SQL that is true while no busy, non-recurring event of the host (other
 * than `exceptEventId`) overlaps `[start, end)`, and the host's day still
 * has room under the cap. Recurring series were checked by `slotsFor`
 * just before; a booking is itself such an event, so two guests racing for
 * one slot meet here.
 */
function slotStillFree(input: {
  userId: string;
  type: BookingTypeRecord;
  start: number;
  end: number;
  exceptEventId: string;
  exceptBookingId: string;
}) {
  const { type } = input;
  const day = hostDay(input.start, type.timeZone);

  return {
    sql: `NOT EXISTS (
        SELECT 1 FROM calendar_events
        WHERE user_id = ? AND id != ? AND rrule IS NULL
          AND transparency = 'busy' AND status != 'cancelled'
          AND starts_at < ? AND max(ends_at, starts_at + 1) > ?)
      AND (? IS NULL OR (
        SELECT count(*) FROM calendar_bookings
        WHERE booking_type_id = ? AND id != ? AND starts_at >= ? AND starts_at < ?) < ?)`,
    params: [
      input.userId,
      input.exceptEventId,
      input.end + type.bufferAfterMinutes * MINUTE,
      input.start - type.bufferBeforeMinutes * MINUTE,
      type.dailyCap,
      type.id,
      input.exceptBookingId,
      day.from,
      day.to,
      type.dailyCap,
    ],
  };
}

export type GuestInput = {
  start: number;
  name: string;
  email: string;
  notes: string;
  timeZone: string;
};

/**
 * Books `input.start` for a guest: checks the slot against every calendar
 * of the host, then inserts the event and the booking in one D1 batch whose
 * first statement checks again, so two guests can't take one slot.
 */
export async function book(
  env: Env,
  db: Database,
  type: BookingTypeRecord,
  input: GuestInput
): Promise<Result<{ booking: BookingRecord; token: string }>> {
  const slots = await slotsFor(db, type, {
    from: input.start,
    to: input.start + 1,
  });

  if (!slots.includes(input.start)) return slotTaken;
  const calendars = await listCalendars(db, type.userId);

  const calendarId =
    calendars.find((calendar) => calendar.id === type.calendarId)?.id ??
    calendars[0]?.id;

  if (!calendarId) return slotTaken;
  const end = input.start + type.durationMinutes * MINUTE;

  const event = newEvent(type.userId, {
    calendarId,
    title: `${type.name}: ${input.name}`,
    description: `Booked by ${input.name} <${input.email}>${input.notes ? `\n\n${input.notes}` : ""}`,
    location: type.location,
    startsAt: input.start,
    endsAt: end,
    timeZone: type.timeZone,
  });

  const token = randomToken();
  const bookingId = createId("bkg");
  const now = Date.now();

  const guard = slotStillFree({
    userId: type.userId,
    type,
    start: input.start,
    end,
    exceptEventId: event.id,
    exceptBookingId: bookingId,
  });

  const [inserted] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO calendar_events
         (id, user_id, calendar_id, uid, title, description, location,
          starts_at, ends_at, time_zone, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}`
    ).bind(
      event.id,
      event.userId,
      event.calendarId,
      event.uid,
      event.title,
      event.description,
      event.location,
      event.startsAt,
      event.endsAt,
      event.timeZone,
      now,
      now,
      ...guard.params
    ),
    env.DB.prepare(
      `INSERT INTO calendar_bookings
         (id, user_id, booking_type_id, event_id, guest_name, guest_email,
          guest_time_zone, notes, starts_at, ends_at, manage_token_hash, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM calendar_events WHERE id = ?)`
    ).bind(
      bookingId,
      type.userId,
      type.id,
      event.id,
      input.name,
      input.email,
      input.timeZone,
      input.notes,
      input.start,
      end,
      await hashToken(token),
      now,
      event.id
    ),
  ]);

  if (!inserted?.meta.changes) return slotTaken;

  const [booking] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, bookingId));

  return booking ? { ok: true, value: { booking, token } } : slotTaken;
}

/** The booking a guest's link names, while it is still ahead. */
export async function bookingByToken(db: Database, token: string) {
  if (!token || token.length > 200) return undefined;

  const [row] = await db
    .select({ booking: bookings, type: bookingTypes, hostName: users.name })
    .from(bookings)
    .innerJoin(bookingTypes, eq(bookings.bookingTypeId, bookingTypes.id))
    .innerJoin(users, eq(bookings.userId, users.id))
    .where(
      and(
        eq(bookings.manageTokenHash, await hashToken(token)),
        gt(bookings.startsAt, Date.now()),
        eq(users.status, "active")
      )
    );

  return row;
}

/**
 * Moves a booking to `start`, re-checked like `book`. The guest gets a new
 * link; the old one stops working.
 */
export async function reschedule(
  env: Env,
  db: Database,
  found: { booking: BookingRecord; type: BookingTypeRecord },
  start: number
): Promise<Result<{ booking: BookingRecord; token: string }>> {
  const { booking, type } = found;

  const slots = await slotsFor(
    db,
    type,
    { from: start, to: start + 1 },
    booking
  );

  if (!slots.includes(start)) return slotTaken;
  const end = start + type.durationMinutes * MINUTE;
  const token = randomToken();

  const guard = slotStillFree({
    userId: booking.userId,
    type,
    start,
    end,
    exceptEventId: booking.eventId,
    exceptBookingId: booking.id,
  });

  const [moved] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE calendar_events
       SET starts_at = ?, ends_at = ?, sequence = sequence + 1, updated_at = ?
       WHERE id = ? AND user_id = ? AND ${guard.sql}`
    ).bind(
      start,
      end,
      Date.now(),
      booking.eventId,
      booking.userId,
      ...guard.params
    ),
    env.DB.prepare(
      `UPDATE calendar_bookings
       SET starts_at = ?, ends_at = ?, manage_token_hash = ?
       WHERE id = ? AND EXISTS (
         SELECT 1 FROM calendar_events WHERE id = ? AND starts_at = ?)`
    ).bind(
      start,
      end,
      await hashToken(token),
      booking.id,
      booking.eventId,
      start
    ),
  ]);

  if (!moved?.meta.changes) return slotTaken;

  return {
    ok: true,
    value: { booking: { ...booking, startsAt: start, endsAt: end }, token },
  };
}

/** Cancels a booking: its event goes, and the booking with it. */
export async function cancelBooking(db: Database, booking: BookingRecord) {
  const deleted = await db
    .delete(events)
    .where(
      and(eq(events.id, booking.eventId), eq(events.userId, booking.userId))
    )
    .returning({ id: events.id });

  return deleted.length > 0;
}

export async function ownBooking(db: Database, userId: string, id: string) {
  const [row] = await db
    .select()
    .from(bookings)
    .where(and(eq(bookings.id, id), eq(bookings.userId, userId)));

  return row;
}

export function upcomingBookings(db: Database, userId: string) {
  return db
    .select({
      id: bookings.id,
      bookingTypeId: bookings.bookingTypeId,
      bookingTypeName: bookingTypes.name,
      eventId: bookings.eventId,
      guestName: bookings.guestName,
      guestEmail: bookings.guestEmail,
      guestTimeZone: bookings.guestTimeZone,
      notes: bookings.notes,
      startsAt: bookings.startsAt,
      endsAt: bookings.endsAt,
      createdAt: bookings.createdAt,
    })
    .from(bookings)
    .innerJoin(bookingTypes, eq(bookings.bookingTypeId, bookingTypes.id))
    .where(and(eq(bookings.userId, userId), gt(bookings.endsAt, Date.now())))
    .orderBy(asc(bookings.startsAt))
    .limit(500);
}

/** Drops bookings that ended more than the retention period ago. */
export async function pruneBookings(db: Database) {
  await db
    .delete(bookings)
    .where(lt(bookings.endsAt, Date.now() - BOOKING_RETENTION_DAYS * DAY));
}

/**
 * Queues `booking.created` or `booking.cancelled`; the module can't send
 * mail, so a webhook is how a guest or host hears about it. Queueing never
 * fails the request.
 */
export function announceBooking(
  context: { env: Env; defer: (task: Promise<unknown>) => void },
  kind: "created" | "cancelled",
  input: {
    booking: BookingRecord;
    type: BookingTypeRecord;
    by: "guest" | "host";
  }
) {
  const { booking, type } = input;

  deferWebhookTask(context.defer, (eventId) =>
    queueWebhookEvent(context.env, {
      eventId,
      eventType:
        kind === "created" ? BOOKING_CREATED_EVENT : BOOKING_CANCELLED_EVENT,
      occurredAt: Date.now(),
      source: {
        kind: "data",
        data: {
          booking: {
            id: booking.id,
            hostUserId: booking.userId,
            bookingType: { id: type.id, slug: type.slug, name: type.name },
            startsAt: new Date(booking.startsAt).toISOString(),
            endsAt: new Date(booking.endsAt).toISOString(),
            guest: {
              name: booking.guestName,
              email: booking.guestEmail,
              timeZone: booking.guestTimeZone,
            },
            notes: booking.notes,
            location: type.location,
          },
          by: input.by,
        },
      },
    })
  );
}
