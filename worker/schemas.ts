import { z } from "zod";

import { BOOKING_SLUG_PATTERN, isValidBookingHandle } from "../shared/booking";
import {
  attendeeRoles,
  calendarEditScopes,
  calendarEventStatuses,
  calendarTransparencies,
  EVENT_DESCRIPTION_MAX,
  EVENT_LOCATION_MAX,
  EVENT_TITLE_MAX,
  formatRecurrenceRule,
  isValidTimeZone,
  MAX_ATTENDEES,
  MAX_EVENT_RANGE_DAYS,
  MAX_IMPORT_CHARS,
  MAX_REMINDER_MINUTES,
  MAX_REMINDERS_PER_EVENT,
  parseRecurrenceRule,
  participationStatuses,
  weekdayCodes,
} from "../shared/calendar";

/** The API's input, parsed at the boundary; shared by the routes and the MCP tools. */

const DAY_MS = 86_400_000;

export const timeZoneSchema = z
  .string()
  .max(100)
  .refine(isValidTimeZone, "Unknown IANA time zone");

/**
 * Epoch milliseconds or an ISO 8601 date-time with offset. Stored instants
 * are whole seconds, so recurrence ids compare exactly.
 */
export const instantSchema = z
  .union([
    z.number().int().min(0).max(8_640_000_000_000_000),
    z.iso.datetime({ offset: true }).transform((value) => Date.parse(value)),
  ])
  .transform((ms) => Math.floor(ms / 1000) * 1000);

/** An instant in a query string: digits, or ISO 8601. */
export const queryInstantSchema = z
  .union([
    z
      .string()
      .regex(/^\d{1,16}$/u)
      .transform(Number),
    z.iso.datetime({ offset: true }),
  ])
  .pipe(instantSchema);

export const rangeQuerySchema = z
  .object({
    from: queryInstantSchema,
    to: queryInstantSchema,
    calendarId: z.string().min(1).max(100).optional(),
  })
  .refine(
    (value) =>
      value.to > value.from &&
      value.to - value.from <= MAX_EVENT_RANGE_DAYS * DAY_MS,
    `The range must be positive and at most ${MAX_EVENT_RANGE_DAYS} days`
  );

export const calendarInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  color: z
    .string()
    .regex(/^#[0-9a-f]{6}$/iu, "A color like #2563eb")
    .transform((value) => value.toLowerCase()),
});

export const calendarPatchSchema = calendarInputSchema.partial().extend({
  visible: z.boolean().optional(),
});

const rruleSchema = z
  .string()
  .max(500)
  .transform((value, context) => {
    const parsed = parseRecurrenceRule(value);

    if ("error" in parsed) {
      context.addIssue({ code: "custom", message: parsed.error });

      return z.NEVER;
    }

    return formatRecurrenceRule(parsed.rule);
  });

const attendeeSchema = z.object({
  address: z
    .email()
    .max(320)
    .transform((value) => value.toLowerCase()),
  name: z
    .string()
    .trim()
    .max(200)
    .transform((value) => value || null)
    .nullable()
    .default(null),
  role: z.enum(attendeeRoles).default("REQ-PARTICIPANT"),
  partstat: z.enum(participationStatuses).default("NEEDS-ACTION"),
});

const eventFieldsSchema = z.object({
  calendarId: z.string().min(1).max(100).optional(),
  title: z.string().trim().min(1).max(EVENT_TITLE_MAX),
  description: z.string().max(EVENT_DESCRIPTION_MAX).optional(),
  location: z.string().max(EVENT_LOCATION_MAX).optional(),
  startsAt: instantSchema,
  endsAt: instantSchema,
  timeZone: timeZoneSchema,
  allDay: z.boolean().optional(),
  status: z.enum(calendarEventStatuses).optional(),
  transparency: z.enum(calendarTransparencies).optional(),
  rrule: rruleSchema
    .nullable()
    .optional()
    .describe(
      "RFC 5545 RRULE without the prefix, e.g. FREQ=WEEKLY;BYDAY=MO,WE; null for none."
    ),
  reminders: z
    .array(z.number().int().min(0).max(MAX_REMINDER_MINUTES))
    .max(MAX_REMINDERS_PER_EVENT)
    .transform((values) => [...new Set(values)].toSorted((a, b) => a - b))
    .optional()
    .describe(
      "Minutes before the start; exported to subscribed calendar apps."
    ),
  attendees: z
    .array(attendeeSchema)
    .max(MAX_ATTENDEES)
    .transform((list) => [
      ...new Map(list.map((item) => [item.address, item])).values(),
    ])
    .optional()
    .describe("Guests, recorded on the event. Nobody is emailed."),
});

export function checkTimes(
  value: { startsAt?: number; endsAt?: number; allDay?: boolean },
  context: z.RefinementCtx
) {
  if (value.startsAt === undefined || value.endsAt === undefined) return;

  if (value.endsAt < value.startsAt) {
    context.addIssue({
      code: "custom",
      path: ["endsAt"],
      message: "endsAt must not be before startsAt",
    });
  }

  if (
    value.allDay &&
    (value.startsAt % DAY_MS !== 0 ||
      value.endsAt % DAY_MS !== 0 ||
      value.endsAt <= value.startsAt)
  ) {
    context.addIssue({
      code: "custom",
      path: ["startsAt"],
      message:
        "All-day events start and end at UTC midnight; the end is exclusive",
    });
  }
}

export const createEventSchema = eventFieldsSchema.superRefine(checkTimes);

export const updateEventFieldsSchema = eventFieldsSchema.partial().extend({
  scope: z
    .enum(calendarEditScopes)
    .optional()
    .describe(
      "For a recurring event: this occurrence, this and following, or all (the default)."
    ),
  occurrenceStart: instantSchema
    .optional()
    .describe(
      "occurrenceStart of the occurrence; required for scope this or following."
    ),
});

export const updateEventSchema =
  updateEventFieldsSchema.superRefine(checkTimes);

export const deleteEventQuerySchema = z.object({
  scope: z.enum(calendarEditScopes).optional(),
  occurrenceStart: queryInstantSchema.optional(),
});

export const importSchema = z.object({
  ics: z.string().min(1).max(MAX_IMPORT_CHARS),
  timeZone: timeZoneSchema
    .optional()
    .describe("Zone for times the file gives without one; UTC by default."),
});

const minuteOfDay = z.number().int().min(0).max(1440);

const timeRangeSchema = z
  .object({ start: minuteOfDay.max(1439), end: minuteOfDay.min(1) })
  .refine(
    (range) => range.end > range.start,
    "A range must end after it starts"
  );

const bookingTypeFieldsSchema = z.object({
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(BOOKING_SLUG_PATTERN, "Use lowercase letters, digits and dashes"),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000),
  location: z.string().max(500),
  durationMinutes: z.number().int().min(5).max(720),
  timeZone: timeZoneSchema,
  weeklyHours: z
    .array(
      z
        .object({
          day: z.enum(weekdayCodes),
          start: minuteOfDay.max(1439),
          end: minuteOfDay.min(1),
        })
        .refine(
          (range) => range.end > range.start,
          "A range must end after it starts"
        )
    )
    .max(70),
  dateOverrides: z
    .array(
      z.object({
        date: z.iso.date(),
        ranges: z.array(timeRangeSchema).max(10),
      })
    )
    .max(400),
  bufferBeforeMinutes: z.number().int().min(0).max(720),
  bufferAfterMinutes: z.number().int().min(0).max(720),
  minimumNoticeMinutes: z
    .number()
    .int()
    .min(0)
    .max(30 * 24 * 60),
  maxDaysAhead: z.number().int().min(1).max(365),
  slotIntervalMinutes: z.number().int().min(5).max(720),
  dailyCap: z.number().int().min(1).max(100).nullable(),
  collectNotes: z.boolean(),
  calendarId: z.string().min(1).max(100).nullable(),
  enabled: z.boolean(),
});

/** Omitted fields take the column defaults; the interval defaults to the duration. */
export const createBookingTypeSchema = bookingTypeFieldsSchema
  .partial()
  .required({ slug: true, name: true, durationMinutes: true, timeZone: true });

export const bookingTypePatchSchema = bookingTypeFieldsSchema.partial();

export const bookingHandleSchema = z.object({
  handle: z
    .string()
    .trim()
    .toLowerCase()
    .refine(
      isValidBookingHandle,
      "Use 3–40 lowercase letters, digits and dashes"
    ),
});

/** What a guest submits on a booking page (a form post). */
export const guestFormSchema = z.object({
  start: z
    .string()
    .regex(/^\d{1,16}$/u)
    .transform(Number),
  name: z.string().trim().min(1, "Enter your name").max(120),
  email: z.email("Enter a valid email address").max(320),
  notes: z.string().trim().max(2000).default(""),
  timeZone: timeZoneSchema,
  /** Honeypot: hidden from people, filled in by naive bots. */
  website: z.string().max(500).default(""),
});
