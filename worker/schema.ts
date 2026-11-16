import { users } from "@open-workspace/core/module";
import { sql } from "drizzle-orm";
import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

import type {
  BookingDateOverride,
  BookingWeeklyRange,
} from "../shared/booking";
import {
  calendarEventStatuses,
  calendarTransparencies,
} from "../shared/calendar";
import type { CalendarAttendee, CalendarOrganizer } from "../shared/calendar";

/**
 * The module's D1 tables, next to core's. Every row belongs to one person
 * (`user_id`) and goes with them: deleting a user cascades to their
 * calendars, events, booking page, booking types and bookings. All instants
 * are UTC epoch milliseconds. `bun run db:generate` writes the migrations to
 * ../migrations.
 */

const createdAt = () =>
  integer("created_at")
    .notNull()
    .default(sql`(unixepoch() * 1000)`);

const owner = () =>
  text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" });

export const calendars = sqliteTable(
  "calendar_calendars",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    name: text("name").notNull(),
    color: text("color").notNull(),
    visible: integer("visible", { mode: "boolean" }).notNull().default(true),
    /**
     * SHA-256 of the calendar's feed token (`/api/calendar-feeds/<token>.ics`);
     * the token itself is shown once, when it is made.
     */
    feedTokenHash: text("feed_token_hash").unique(),
    createdAt: createdAt(),
  },
  (table) => [index("calendar_calendars_user_idx").on(table.userId)]
);

/**
 * One row per series master or single event (`recurrenceId` null) and one
 * per changed occurrence (`recurrenceId` = the occurrence's original
 * start). All-day events use UTC midnights with an exclusive end.
 */
export const events = sqliteTable(
  "calendar_events",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    calendarId: text("calendar_id")
      .notNull()
      .references(() => calendars.id, { onDelete: "cascade" }),
    uid: text("uid").notNull(),
    recurrenceId: integer("recurrence_id"),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    location: text("location").notNull().default(""),
    startsAt: integer("starts_at").notNull(),
    endsAt: integer("ends_at").notNull(),
    timeZone: text("time_zone").notNull(),
    allDay: integer("all_day", { mode: "boolean" }).notNull().default(false),
    status: text("status", { enum: calendarEventStatuses })
      .notNull()
      .default("confirmed"),
    transparency: text("transparency", { enum: calendarTransparencies })
      .notNull()
      .default("busy"),
    sequence: integer("sequence").notNull().default(0),
    rrule: text("rrule"),
    exdates: text("exdates", { mode: "json" })
      .$type<number[]>()
      .notNull()
      .default(sql`'[]'`),
    /** Minutes before the start; exported as VALARMs, so subscribed phones remind. */
    reminders: text("reminders", { mode: "json" })
      .$type<number[]>()
      .notNull()
      .default(sql`'[]'`),
    organizer: text("organizer", { mode: "json" }).$type<CalendarOrganizer>(),
    attendees: text("attendees", { mode: "json" })
      .$type<CalendarAttendee[]>()
      .notNull()
      .default(sql`'[]'`),
    createdAt: createdAt(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("calendar_events_master_uid_unique")
      .on(table.userId, table.uid)
      .where(sql`${table.recurrenceId} IS NULL`),
    uniqueIndex("calendar_events_override_unique").on(
      table.userId,
      table.uid,
      table.recurrenceId
    ),
    index("calendar_events_user_start_idx").on(table.userId, table.startsAt),
    index("calendar_events_calendar_idx").on(table.calendarId),
  ]
);

/** A person's public booking page address, `/book/<handle>`. */
export const bookingHandles = sqliteTable("calendar_booking_handles", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  handle: text("handle").notNull().unique(),
  createdAt: createdAt(),
});

/** What a guest can book at `/book/<handle>/<slug>`; times as in `BookingRules`. */
export const bookingTypes = sqliteTable(
  "calendar_booking_types",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    location: text("location").notNull().default(""),
    durationMinutes: integer("duration_minutes").notNull(),
    timeZone: text("time_zone").notNull(),
    weeklyHours: text("weekly_hours", { mode: "json" })
      .$type<BookingWeeklyRange[]>()
      .notNull()
      .default(sql`'[]'`),
    dateOverrides: text("date_overrides", { mode: "json" })
      .$type<BookingDateOverride[]>()
      .notNull()
      .default(sql`'[]'`),
    bufferBeforeMinutes: integer("buffer_before_minutes").notNull().default(0),
    bufferAfterMinutes: integer("buffer_after_minutes").notNull().default(0),
    minimumNoticeMinutes: integer("minimum_notice_minutes")
      .notNull()
      .default(0),
    maxDaysAhead: integer("max_days_ahead").notNull().default(60),
    slotIntervalMinutes: integer("slot_interval_minutes").notNull(),
    dailyCap: integer("daily_cap"),
    collectNotes: integer("collect_notes", { mode: "boolean" })
      .notNull()
      .default(true),
    /** Null: the person's first calendar. */
    calendarId: text("calendar_id").references(() => calendars.id, {
      onDelete: "set null",
    }),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
    createdAt: createdAt(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("calendar_booking_types_slug_unique").on(
      table.userId,
      table.slug
    ),
  ]
);

/**
 * A guest's booking and the event it made. Deleting the event (or the
 * booking type) deletes the booking; cancelling deletes both. The guest's
 * cancel/reschedule link is a random token, stored as its SHA-256.
 */
export const bookings = sqliteTable(
  "calendar_bookings",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    bookingTypeId: text("booking_type_id")
      .notNull()
      .references(() => bookingTypes.id, { onDelete: "cascade" }),
    eventId: text("event_id")
      .notNull()
      .unique()
      .references(() => events.id, { onDelete: "cascade" }),
    guestName: text("guest_name").notNull(),
    guestEmail: text("guest_email").notNull(),
    guestTimeZone: text("guest_time_zone").notNull(),
    notes: text("notes").notNull().default(""),
    startsAt: integer("starts_at").notNull(),
    endsAt: integer("ends_at").notNull(),
    manageTokenHash: text("manage_token_hash").notNull().unique(),
    createdAt: createdAt(),
  },
  (table) => [
    index("calendar_bookings_user_start_idx").on(table.userId, table.startsAt),
    index("calendar_bookings_type_start_idx").on(
      table.bookingTypeId,
      table.startsAt
    ),
  ]
);

export type CalendarRecord = typeof calendars.$inferSelect;

export type CalendarEventRecord = typeof events.$inferSelect;

export type NewCalendarEvent = typeof events.$inferInsert;

export type BookingTypeRecord = typeof bookingTypes.$inferSelect;

export type BookingRecord = typeof bookings.$inferSelect;
