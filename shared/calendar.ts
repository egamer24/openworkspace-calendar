/**
 * Calendar values the Worker and the browser share: the stored RRULE
 * subset, event statuses, and wall-clock ⇄ UTC conversion in IANA zones
 * through `Intl`, which both runtimes carry.
 */

export const calendarEventStatuses = [
  "confirmed",
  "tentative",
  "cancelled",
] as const;

export type CalendarEventStatus = (typeof calendarEventStatuses)[number];

export const calendarTransparencies = ["busy", "free"] as const;

export type CalendarTransparency = (typeof calendarTransparencies)[number];

/** How an edit or deletion of one occurrence applies to its series. */
export const calendarEditScopes = ["this", "following", "all"] as const;

export type CalendarEditScope = (typeof calendarEditScopes)[number];

export const recurrenceFrequencies = [
  "DAILY",
  "WEEKLY",
  "MONTHLY",
  "YEARLY",
] as const;

export type RecurrenceFrequency = (typeof recurrenceFrequencies)[number];

export const weekdayCodes = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;

export type WeekdayCode = (typeof weekdayCodes)[number];

export const MAX_CALENDARS = 50;
export const MAX_REMINDERS_PER_EVENT = 5;

/** Four weeks. */
export const MAX_REMINDER_MINUTES = 40_320;
export const MAX_EVENT_RANGE_DAYS = 400;
export const MAX_ATTENDEES = 100;
export const EVENT_TITLE_MAX = 500;
export const EVENT_DESCRIPTION_MAX = 10_000;
export const EVENT_LOCATION_MAX = 500;

/** An .ics upload, as text. */
export const MAX_IMPORT_CHARS = 2_000_000;

export const attendeeRoles = [
  "REQ-PARTICIPANT",
  "OPT-PARTICIPANT",
  "CHAIR",
  "NON-PARTICIPANT",
] as const;

export type AttendeeRole = (typeof attendeeRoles)[number];

export const participationStatuses = [
  "NEEDS-ACTION",
  "ACCEPTED",
  "TENTATIVE",
  "DECLINED",
  "DELEGATED",
] as const;

export type ParticipationStatus = (typeof participationStatuses)[number];

/** Who organizes an event, as an imported .ics names them. */
export type CalendarOrganizer = { address: string; name: string | null };

/** A guest of an event. Recorded and exported; nobody is emailed. */
export type CalendarAttendee = {
  address: string;
  name: string | null;
  role: AttendeeRole;
  partstat: ParticipationStatus;
};

export type RecurrenceRule = {
  freq: RecurrenceFrequency;
  interval: number;
  /** `MO`, or with an ordinal for monthly/yearly rules: `2TU`, `-1FR`. */
  byDay?: string[];
  byMonthDay?: number[];
  byMonth?: number[];
  count?: number;
  /** UTC date-time, `YYYYMMDDTHHMMSSZ`. */
  until?: string;
};

const BY_DAY = /^([+-]?(?:[1-9]|[1-4]\d|5[0-3]))?(MO|TU|WE|TH|FR|SA|SU)$/u;
const UNTIL = /^\d{8}T\d{6}Z$/u;

function isFrequency(value: string): value is RecurrenceFrequency {
  return recurrenceFrequencies.some((frequency) => frequency === value);
}

function isWeekday(value: string): value is WeekdayCode {
  return weekdayCodes.some((day) => day === value);
}

function integerList(
  value: string,
  max: number,
  allowNegative: boolean
): number[] | null {
  const items = value.split(",").map(Number);

  return items.every(
    (item) =>
      Number.isInteger(item) &&
      Math.abs(item) >= 1 &&
      Math.abs(item) <= max &&
      (allowNegative || item > 0)
  )
    ? items
    : null;
}

type RulePartResult = { rule: RecurrenceRule } | { error: string };

function applyRulePart(
  rule: RecurrenceRule,
  key: string,
  raw: string
): RulePartResult {
  switch (key) {
    case "INTERVAL": {
      const interval = Number(raw);

      if (!Number.isInteger(interval) || interval < 1 || interval > 999) {
        return { error: "INTERVAL must be between 1 and 999" };
      }

      return { rule: { ...rule, interval } };
    }

    case "COUNT": {
      const count = Number(raw);

      if (!Number.isInteger(count) || count < 1 || count > 5000) {
        return { error: "COUNT must be between 1 and 5000" };
      }

      return { rule: { ...rule, count } };
    }

    case "UNTIL": {
      return UNTIL.test(raw)
        ? { rule: { ...rule, until: raw } }
        : { error: "UNTIL must be a UTC date-time" };
    }

    case "BYDAY": {
      const days = raw.split(",");

      if (!days.every((day) => BY_DAY.test(day))) {
        return { error: "Invalid BYDAY" };
      }

      if (
        (rule.freq === "DAILY" || rule.freq === "WEEKLY") &&
        !days.every(isWeekday)
      ) {
        return { error: "BYDAY ordinals need a monthly or yearly rule" };
      }

      return { rule: { ...rule, byDay: days } };
    }

    case "BYMONTHDAY": {
      const days = integerList(raw, 31, true);

      return days
        ? { rule: { ...rule, byMonthDay: days } }
        : { error: "Invalid BYMONTHDAY" };
    }

    case "BYMONTH": {
      const months = integerList(raw, 12, false);

      return months
        ? { rule: { ...rule, byMonth: months } }
        : { error: "Invalid BYMONTH" };
    }

    default: {
      return { error: `Unsupported rule part ${key}` };
    }
  }
}

/**
 * Parses the RFC 5545 RRULE subset the module stores. Anything outside it is
 * rejected rather than dropped, so imports can say what they skipped.
 */
export function parseRecurrenceRule(value: string): RulePartResult {
  const parts = new Map<string, string>();

  for (const part of value
    .trim()
    .replace(/^RRULE:/iu, "")
    .split(";")) {
    if (!part) continue;
    const [key, raw] = part.split("=", 2);

    if (!key || raw === undefined) {
      return { error: `Invalid rule part "${part}"` };
    }

    parts.set(key.toUpperCase(), raw.toUpperCase());
  }

  const freq = parts.get("FREQ") ?? "";

  if (!isFrequency(freq)) return { error: `Unsupported FREQ "${freq}"` };

  let rule: RecurrenceRule = { freq, interval: 1 };

  for (const [key, raw] of parts) {
    if (key === "FREQ" || key === "WKST") continue;
    const result = applyRulePart(rule, key, raw);

    if ("error" in result) return result;
    ({ rule } = result);
  }

  if (rule.count && rule.until) {
    return { error: "COUNT and UNTIL cannot both be set" };
  }

  return { rule };
}

export function formatRecurrenceRule(rule: RecurrenceRule) {
  return [
    `FREQ=${rule.freq}`,
    rule.interval > 1 ? `INTERVAL=${rule.interval}` : null,
    rule.byDay?.length ? `BYDAY=${rule.byDay.join(",")}` : null,
    rule.byMonthDay?.length ? `BYMONTHDAY=${rule.byMonthDay.join(",")}` : null,
    rule.byMonth?.length ? `BYMONTH=${rule.byMonth.join(",")}` : null,
    rule.count ? `COUNT=${rule.count}` : null,
    rule.until ? `UNTIL=${rule.until}` : null,
  ]
    .filter(Boolean)
    .join(";");
}

export function isValidTimeZone(value: string) {
  try {
    return Boolean(
      new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions()
        .timeZone
    );
  } catch {
    return false;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string) {
  let value = formatters.get(timeZone);

  if (!value) {
    value = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, value);
  }

  return value;
}

export type WallClock = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

/** The date and time an instant shows on a clock in `timeZone`. */
export function wallClock(ms: number, timeZone: string): WallClock {
  const parts = new Map(
    formatter(timeZone)
      .formatToParts(new Date(ms))
      .map((part) => [part.type, Number(part.value)])
  );

  return {
    year: parts.get("year") ?? 0,
    month: parts.get("month") ?? 1,
    day: parts.get("day") ?? 1,
    hour: parts.get("hour") ?? 0,
    minute: parts.get("minute") ?? 0,
    second: parts.get("second") ?? 0,
  };
}

function wallClockAsUtc(value: WallClock) {
  return Date.UTC(
    value.year,
    value.month - 1,
    value.day,
    value.hour,
    value.minute,
    value.second
  );
}

/** UTC offset of `timeZone` at instant `ms`, in milliseconds. */
export function zoneOffset(ms: number, timeZone: string) {
  const whole = Math.floor(ms / 1000) * 1000;

  return wallClockAsUtc(wallClock(whole, timeZone)) - whole;
}

/**
 * Converts a wall-clock time in `timeZone` to UTC. A time a DST jump skips
 * resolves to the later offset, and a repeated one to its first occurrence,
 * as RFC 5545 §3.3.5 says.
 */
export function zonedToUtc(value: WallClock, timeZone: string) {
  const guess = wallClockAsUtc(value);

  // The offsets a day either side cover any transition near this time.
  const candidates = [
    ...new Set(
      [-86_400_000, 86_400_000].map(
        (delta) => guess - zoneOffset(guess + delta, timeZone)
      )
    ),
  ];

  const exact = candidates.filter(
    (ms) => wallClockAsUtc(wallClock(ms, timeZone)) === guess
  );

  return exact.length ? Math.min(...exact) : Math.max(...candidates);
}

const pad = (value: number) => String(value).padStart(2, "0");

/** `YYYY-MM-DD` of an instant in a time zone. */
export function localDateKey(ms: number, timeZone: string) {
  const local = wallClock(ms, timeZone);

  return `${local.year}-${pad(local.month)}-${pad(local.day)}`;
}
