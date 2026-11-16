import {
  attendeeRoles,
  EVENT_DESCRIPTION_MAX,
  EVENT_LOCATION_MAX,
  EVENT_TITLE_MAX,
  formatRecurrenceRule,
  isValidTimeZone,
  MAX_ATTENDEES,
  MAX_REMINDER_MINUTES,
  MAX_REMINDERS_PER_EVENT,
  parseRecurrenceRule,
  participationStatuses,
  wallClock,
  zonedToUtc,
  zoneOffset,
} from "../shared/calendar";
import type {
  CalendarAttendee,
  CalendarEventStatus,
  CalendarOrganizer,
  CalendarTransparency,
} from "../shared/calendar";
import { formatIcsDate, formatIcsLocal, formatIcsUtc } from "./recurrence";
import type { CalendarEventRecord } from "./schema";

/**
 * RFC 5545 text: serializing a calendar for feeds and exports, and parsing
 * the VEVENTs of an uploaded file. No iTIP: the module can't send or
 * receive mail, so everything is PUBLISH.
 */

const CRLF = "\r\n";
const encoder = new TextEncoder();
const DAY_MS = 86_400_000;

export function escapeIcsText(value: string) {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll(";", "\\;")
    .replaceAll(",", "\\,")
    .replaceAll(/\r\n|\r|\n/gu, "\\n");
}

/** Folds a content line at 75 octets without splitting UTF-8 sequences. */
export function foldIcsLine(line: string) {
  const chunks: string[] = [];
  let current = "";
  let bytes = 0;

  for (const character of line) {
    const size = encoder.encode(character).length;
    const limit = chunks.length ? 74 : 75;

    if (bytes + size > limit) {
      chunks.push(current);
      current = "";
      bytes = 0;
    }

    current += character;
    bytes += size;
  }

  chunks.push(current);

  return chunks.join(`${CRLF} `);
}

function formatOffset(ms: number) {
  const sign = ms < 0 ? "-" : "+";
  const total = Math.abs(Math.round(ms / 1000));
  const hours = String(Math.floor(total / 3600)).padStart(2, "0");
  const minutes = String(Math.floor((total % 3600) / 60)).padStart(2, "0");
  const seconds = total % 60;

  return `${sign}${hours}${minutes}${seconds ? String(seconds).padStart(2, "0") : ""}`;
}

/**
 * Builds a VTIMEZONE from the runtime's IANA data: one observance per actual
 * offset change between `fromYear` and `toYear`, found by weekly probing and
 * a binary search to the second. Single-onset observances avoid guessing the
 * zone's yearly rule and stay exact for the years a feed needs.
 */
export function vtimezoneLines(
  timeZone: string,
  fromYear: number,
  toYear: number
) {
  const start = Date.UTC(fromYear, 0, 1);
  const end = Date.UTC(toYear + 1, 0, 1);
  const week = 7 * DAY_MS;
  const transitions: { at: number; from: number; to: number }[] = [];
  let previous = zoneOffset(start, timeZone);

  for (let probe = start + week; probe < end + week; probe += week) {
    const offset = zoneOffset(probe, timeZone);

    if (offset === previous) continue;
    let low = probe - week;
    let high = probe;

    while (high - low > 1000) {
      const middle = Math.floor((low + high) / 2000) * 1000;

      if (zoneOffset(middle, timeZone) === previous) low = middle;
      else high = middle;
    }

    transitions.push({ at: high, from: previous, to: offset });
    previous = offset;
  }

  const initial = zoneOffset(start, timeZone);

  const observance = (at: number, from: number, to: number) => {
    const kind = to > from ? "DAYLIGHT" : "STANDARD";

    return [
      `BEGIN:${kind}`,
      `DTSTART:${formatIcsLocal(wallClock(at + from, "UTC"))}`,
      `TZOFFSETFROM:${formatOffset(from)}`,
      `TZOFFSETTO:${formatOffset(to)}`,
      `END:${kind}`,
    ];
  };

  return [
    "BEGIN:VTIMEZONE",
    `TZID:${timeZone}`,
    ...observance(start, initial, initial),
    ...transitions.flatMap((item) => observance(item.at, item.from, item.to)),
    "END:VTIMEZONE",
  ];
}

/** Parameter values are quoted; RFC 5545 forbids DQUOTE and controls inside. */
function paramValue(value: string) {
  return `"${value.replaceAll(/["\p{Cc}]/gu, "")}"`;
}

/** An address as a CAL-ADDRESS; anything that could break the line is dropped. */
function mailto(address: string) {
  return `mailto:${address.replaceAll(/[\s;:,"\p{Cc}]/gu, "")}`;
}

function participantLines(
  event: Pick<CalendarEventRecord, "organizer" | "attendees">
) {
  const lines: string[] = [];

  if (event.organizer) {
    const name = event.organizer.name
      ? `;CN=${paramValue(event.organizer.name)}`
      : "";

    lines.push(`ORGANIZER${name}:${mailto(event.organizer.address)}`);
  }

  for (const attendee of event.attendees) {
    lines.push(
      `${[
        "ATTENDEE",
        ...(attendee.name ? [`CN=${paramValue(attendee.name)}`] : []),
        `ROLE=${attendee.role}`,
        `PARTSTAT=${attendee.partstat}`,
      ].join(";")}:${mailto(attendee.address)}`
    );
  }

  return lines;
}

/** What serialization needs from a stored or parsed event. */
export type IcsEvent = Omit<
  CalendarEventRecord,
  "id" | "userId" | "calendarId" | "createdAt" | "updatedAt"
> & { createdAt?: number; updatedAt?: number };

const statusNames: Record<CalendarEventStatus, string> = {
  confirmed: "CONFIRMED",
  tentative: "TENTATIVE",
  cancelled: "CANCELLED",
};

/**
 * Serializes one calendar. Recurring timed series use `TZID` local times
 * (with a generated VTIMEZONE) so they keep their wall-clock time across
 * DST; everything else uses UTC, which needs no time zone definition.
 * All-day events use `VALUE=DATE`.
 */
export function serializeCalendar(input: {
  name?: string;
  events: IcsEvent[];
  now?: number;
}) {
  const now = input.now ?? Date.now();

  const masters = new Map(
    input.events
      .filter((event) => event.recurrenceId === null)
      .map((event) => [event.uid, event])
  );

  const zoned = (event: IcsEvent) =>
    Boolean(event.rrule) && !event.allDay && event.timeZone !== "UTC";

  const zoneYears = new Map<string, { from: number; to: number }>();

  for (const event of masters.values()) {
    if (!zoned(event)) continue;
    const from = wallClock(event.startsAt, "UTC").year;
    const to = Math.max(from, wallClock(now, "UTC").year) + 10;
    const current = zoneYears.get(event.timeZone);
    zoneYears.set(event.timeZone, {
      from: Math.min(current?.from ?? from, from),
      to: Math.max(current?.to ?? to, to),
    });
  }

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//OpenWorkspace//Calendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    ...(input.name === undefined
      ? []
      : [`X-WR-CALNAME:${escapeIcsText(input.name)}`]),
  ];

  for (const [timeZone, years] of zoneYears) {
    lines.push(...vtimezoneLines(timeZone, years.from, years.to));
  }

  const date = (name: string, ms: number, style: IcsEvent) => {
    if (style.allDay) {
      return `${name};VALUE=DATE:${formatIcsDate(wallClock(ms, "UTC"))}`;
    }

    if (zoned(style)) {
      return `${name};TZID=${style.timeZone}:${formatIcsLocal(wallClock(ms, style.timeZone))}`;
    }

    return `${name}:${formatIcsUtc(ms)}`;
  };

  for (const event of input.events) {
    const master = event.recurrenceId === null ? event : masters.get(event.uid);

    if (!master) continue;
    // An override written in the master's style keeps RECURRENCE-ID
    // comparable; its own times can always be UTC.
    const own = event.recurrenceId === null ? event : { ...event, rrule: null };

    lines.push(
      "BEGIN:VEVENT",
      `UID:${escapeIcsText(event.uid)}`,
      `DTSTAMP:${formatIcsUtc(now)}`,
      ...(event.createdAt === undefined
        ? []
        : [`CREATED:${formatIcsUtc(event.createdAt)}`]),
      ...(event.updatedAt === undefined
        ? []
        : [`LAST-MODIFIED:${formatIcsUtc(event.updatedAt)}`]),
      `SEQUENCE:${event.sequence}`,
      `SUMMARY:${escapeIcsText(event.title)}`,
      ...participantLines(event)
    );

    if (event.description) {
      lines.push(`DESCRIPTION:${escapeIcsText(event.description)}`);
    }

    if (event.location) lines.push(`LOCATION:${escapeIcsText(event.location)}`);
    lines.push(
      `STATUS:${statusNames[event.status]}`,
      `TRANSP:${event.transparency === "free" ? "TRANSPARENT" : "OPAQUE"}`,
      date("DTSTART", event.startsAt, own),
      date("DTEND", event.endsAt, own)
    );

    if (event.recurrenceId !== null) {
      lines.push(date("RECURRENCE-ID", event.recurrenceId, master));
    } else if (event.rrule) {
      lines.push(`RRULE:${event.rrule}`);

      for (const exdate of event.exdates.toSorted((a, b) => a - b)) {
        lines.push(date("EXDATE", exdate, event));
      }
    }

    for (const minutes of event.reminders) {
      lines.push(
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        `DESCRIPTION:${escapeIcsText(event.title)}`,
        `TRIGGER:-PT${minutes}M`,
        "END:VALARM"
      );
    }

    lines.push("END:VEVENT");
  }

  lines.push("END:VCALENDAR");

  return `${lines.map(foldIcsLine).join(CRLF)}${CRLF}`;
}

type ContentLine = {
  name: string;
  params: Map<string, string>;
  value: string;
};

/**
 * Splits `NAME;PARAM=a;PARAM="b;c":value`. One pass finds the unquoted ';'
 * separators and the first unquoted ':' — a lookahead regex split was
 * quadratic in the number of semicolons, so one long line could burn the
 * Worker's CPU.
 */
export function parseContentLine(line: string): ContentLine | null {
  let index = 0;
  let quoted = false;
  const cuts: number[] = [];

  for (; index < line.length; index += 1) {
    const character = line[index];

    if (character === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (character === ":") break;
    else if (character === ";") cuts.push(index);
  }

  if (index >= line.length) return null;

  const [name = "", ...rawParams] = [-1, ...cuts].map((cut, position) =>
    line.slice(cut + 1, cuts[position] ?? index)
  );

  const params = new Map<string, string>();

  for (const param of rawParams) {
    const [key, ...rest] = param.split("=");

    if (key) {
      params.set(key.toUpperCase(), rest.join("=").replaceAll(/^"|"$/gu, ""));
    }
  }

  return { name: name.toUpperCase(), params, value: line.slice(index + 1) };
}

export function unescapeIcsText(value: string) {
  return value.replaceAll(/\\([\\;,nN])/gu, (_, character: string) =>
    character.toLowerCase() === "n" ? "\n" : character
  );
}

class UnsupportedEvent extends Error {}

/**
 * Outlook and Exchange name zones with Windows ids (and ship a VTIMEZONE).
 * The common ones map to IANA names so their events keep DST rules.
 */
const windowsZones = new Map([
  ["UTC", "UTC"],
  ["Coordinated Universal Time", "UTC"],
  ["Hawaiian Standard Time", "Pacific/Honolulu"],
  ["Alaskan Standard Time", "America/Anchorage"],
  ["Pacific Standard Time", "America/Los_Angeles"],
  ["Mountain Standard Time", "America/Denver"],
  ["US Mountain Standard Time", "America/Phoenix"],
  ["Central Standard Time", "America/Chicago"],
  ["Eastern Standard Time", "America/New_York"],
  ["Atlantic Standard Time", "America/Halifax"],
  ["SA Pacific Standard Time", "America/Bogota"],
  ["E. South America Standard Time", "America/Sao_Paulo"],
  ["GMT Standard Time", "Europe/London"],
  ["Greenwich Standard Time", "Atlantic/Reykjavik"],
  ["W. Europe Standard Time", "Europe/Berlin"],
  ["Romance Standard Time", "Europe/Paris"],
  ["Central Europe Standard Time", "Europe/Budapest"],
  ["Central European Standard Time", "Europe/Warsaw"],
  ["E. Europe Standard Time", "Europe/Chisinau"],
  ["FLE Standard Time", "Europe/Kiev"],
  ["GTB Standard Time", "Europe/Bucharest"],
  ["Russian Standard Time", "Europe/Moscow"],
  ["Israel Standard Time", "Asia/Jerusalem"],
  ["South Africa Standard Time", "Africa/Johannesburg"],
  ["Arabian Standard Time", "Asia/Dubai"],
  ["India Standard Time", "Asia/Kolkata"],
  ["SE Asia Standard Time", "Asia/Bangkok"],
  ["China Standard Time", "Asia/Shanghai"],
  ["Singapore Standard Time", "Asia/Singapore"],
  ["Tokyo Standard Time", "Asia/Tokyo"],
  ["Korea Standard Time", "Asia/Seoul"],
  ["AUS Eastern Standard Time", "Australia/Sydney"],
  ["New Zealand Standard Time", "Pacific/Auckland"],
]);

function ianaZone(tzid: string) {
  if (isValidTimeZone(tzid)) return tzid;

  return windowsZones.get(tzid) ?? null;
}

const ICS_DATE = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/u;

function parseIcsInstant(
  value: string,
  params: Map<string, string>,
  floatingZone: string
) {
  const match = ICS_DATE.exec(value);

  if (!match) throw new UnsupportedEvent(`Invalid date "${value}"`);
  const [, year, month, day, hour, minute, second, utc] = match;

  const clock = {
    year: Number(year),
    month: Number(month),
    day: Number(day),
    hour: Number(hour ?? 0),
    minute: Number(minute ?? 0),
    second: Number(second ?? 0),
  };

  if (params.get("VALUE") === "DATE" || hour === undefined) {
    return {
      ms: zonedToUtc(clock, "UTC"),
      allDay: true,
      timeZone: null,
      utc: false,
    };
  }

  if (utc) {
    return {
      ms: zonedToUtc(clock, "UTC"),
      allDay: false,
      timeZone: null,
      utc: true,
    };
  }

  const tzid = params.get("TZID");
  const timeZone = ianaZone(tzid ?? floatingZone);

  if (!timeZone) {
    throw new UnsupportedEvent(`Unsupported time zone "${tzid ?? ""}"`);
  }

  return {
    ms: zonedToUtc(clock, timeZone),
    allDay: false,
    timeZone: tzid ? timeZone : null,
    utc: false,
  };
}

const ICS_DURATION =
  /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/u;

function parseDuration(value: string) {
  const match = ICS_DURATION.exec(value);

  if (!match || value === "P" || value.endsWith("T")) return null;
  const [, sign, weeks, days, hours, minutes, seconds] = match;

  const ms =
    Number(weeks ?? 0) * 7 * DAY_MS +
    Number(days ?? 0) * DAY_MS +
    Number(hours ?? 0) * 3_600_000 +
    Number(minutes ?? 0) * 60_000 +
    Number(seconds ?? 0) * 1000;

  return sign === "-" ? -ms : ms;
}

export type ParsedIcsEvent = {
  uid: string;
  recurrenceId: number | null;
  title: string;
  description: string;
  location: string;
  startsAt: number;
  endsAt: number;
  timeZone: string;
  allDay: boolean;
  status: CalendarEventStatus;
  transparency: CalendarTransparency;
  sequence: number;
  rrule: string | null;
  exdates: number[];
  reminders: number[];
  organizer: CalendarOrganizer | null;
  attendees: CalendarAttendee[];
};

export type IcsSkip = {
  uid: string | null;
  title: string | null;
  reason: string;
};

function unfold(text: string) {
  return text
    .replaceAll(/\r\n|\r/gu, "\n")
    .replaceAll(/\n[ \t]/gu, "")
    .split("\n");
}

function calAddress(value: string) {
  const address = value.replace(/^mailto:/iu, "").trim();

  return address.includes("@") && address.length <= 320
    ? address.toLowerCase()
    : null;
}

function attendeeFromLine(line: ContentLine): CalendarAttendee | null {
  const address = calAddress(line.value);

  if (!address) return null;
  const role = line.params.get("ROLE")?.toUpperCase();
  const partstat = line.params.get("PARTSTAT")?.toUpperCase();

  return {
    address,
    name: line.params.get("CN")?.trim().slice(0, 200) || null,
    role: attendeeRoles.find((item) => item === role) ?? "REQ-PARTICIPANT",
    partstat:
      participationStatuses.find((item) => item === partstat) ?? "NEEDS-ACTION",
  };
}

function eventEnd(
  lines: ContentLine[],
  start: { ms: number; allDay: boolean },
  floatingZone: string
) {
  const endLine = lines.find((line) => line.name === "DTEND");
  const durationLine = lines.find((line) => line.name === "DURATION");
  let endsAt = start.ms + (start.allDay ? DAY_MS : 0);

  if (endLine) {
    endsAt = parseIcsInstant(endLine.value, endLine.params, floatingZone).ms;
  } else if (durationLine) {
    const duration = parseDuration(durationLine.value);

    if (duration === null || duration < 0) {
      throw new UnsupportedEvent("Invalid DURATION");
    }

    endsAt = start.ms + duration;
  }

  if (endsAt < start.ms) throw new UnsupportedEvent("DTEND is before DTSTART");

  return start.allDay && endsAt === start.ms ? endsAt + DAY_MS : endsAt;
}

function eventRule(ruleLine: ContentLine | undefined, allDay: boolean) {
  if (!ruleLine) return null;

  // Stored UNTIL is always a UTC date-time; DATE and floating forms are
  // widespread in exports, so normalize them first.
  const value = ruleLine.value
    .toUpperCase()
    .replace(
      /UNTIL=(\d{8})(T\d{6})?Z?/u,
      (_, day: string, time?: string) =>
        `UNTIL=${day}${time ?? (allDay ? "T000000" : "T235959")}Z`
    );

  const parsed = parseRecurrenceRule(value);

  if ("error" in parsed) throw new UnsupportedEvent(parsed.error);

  return formatRecurrenceRule(parsed.rule);
}

function eventReminders(lines: ContentLine[]) {
  const minutes = lines.flatMap((line) => {
    if (
      line.name !== "TRIGGER" ||
      line.params.get("RELATED") === "END" ||
      line.params.get("VALUE") === "DATE-TIME"
    ) {
      return [];
    }

    const offset = parseDuration(line.value);

    if (offset === null || offset > 0) return [];
    const before = Math.round(-offset / 60_000);

    return before <= MAX_REMINDER_MINUTES ? [before] : [];
  });

  return [...new Set(minutes)].slice(0, MAX_REMINDERS_PER_EVENT);
}

function eventStatus(value: string | undefined): CalendarEventStatus {
  if (value === "TENTATIVE") return "tentative";

  return value === "CANCELLED" ? "cancelled" : "confirmed";
}

function eventFromLines(
  lines: ContentLine[],
  floatingZone: string
): ParsedIcsEvent {
  const single = (name: string) => lines.find((line) => line.name === name);
  const uid = single("UID")?.value;

  if (!uid) throw new UnsupportedEvent("Missing UID");
  const startLine = single("DTSTART");

  if (!startLine) throw new UnsupportedEvent("Missing DTSTART");

  if (single("RDATE")) throw new UnsupportedEvent("RDATE is not supported");

  if (lines.filter((line) => line.name === "RRULE").length > 1) {
    throw new UnsupportedEvent("Multiple RRULEs are not supported");
  }

  const start = parseIcsInstant(
    startLine.value,
    startLine.params,
    floatingZone
  );

  const rrule = eventRule(single("RRULE"), start.allDay);
  const recurrenceLine = single("RECURRENCE-ID");

  const exdates = lines
    .filter((line) => line.name === "EXDATE")
    .flatMap((line) =>
      line.value
        .split(",")
        .map((value) => parseIcsInstant(value, line.params, floatingZone).ms)
    );

  const sequence = Number(single("SEQUENCE")?.value ?? 0);
  const organizerLine = single("ORGANIZER");

  const organizerAddress = organizerLine
    ? calAddress(organizerLine.value)
    : null;

  // Video links from Google Meet and Teams stand in for a missing location.
  const conference =
    single("X-GOOGLE-CONFERENCE") ?? single("X-MICROSOFT-SKYPETEAMSMEETINGURL");

  return {
    uid: unescapeIcsText(uid).slice(0, 500),
    recurrenceId: recurrenceLine
      ? parseIcsInstant(
          recurrenceLine.value,
          recurrenceLine.params,
          floatingZone
        ).ms
      : null,
    title:
      unescapeIcsText(single("SUMMARY")?.value ?? "").slice(
        0,
        EVENT_TITLE_MAX
      ) || "(no title)",
    description: unescapeIcsText(single("DESCRIPTION")?.value ?? "").slice(
      0,
      EVENT_DESCRIPTION_MAX
    ),
    location: unescapeIcsText(
      single("LOCATION")?.value || conference?.value || ""
    ).slice(0, EVENT_LOCATION_MAX),
    startsAt: start.ms,
    endsAt: eventEnd(lines, start, floatingZone),
    timeZone: start.timeZone ?? (start.utc && rrule ? "UTC" : floatingZone),
    allDay: start.allDay,
    status: eventStatus(single("STATUS")?.value.toUpperCase()),
    transparency:
      single("TRANSP")?.value.toUpperCase() === "TRANSPARENT" ? "free" : "busy",
    sequence: Number.isInteger(sequence) && sequence >= 0 ? sequence : 0,
    rrule,
    exdates: [...new Set(exdates)],
    reminders: eventReminders(lines),
    organizer: organizerAddress
      ? {
          address: organizerAddress,
          name: organizerLine?.params.get("CN")?.trim().slice(0, 200) || null,
        }
      : null,
    attendees: lines
      .flatMap((line) =>
        line.name === "ATTENDEE" ? (attendeeFromLine(line) ?? []) : []
      )
      .slice(0, MAX_ATTENDEES),
  };
}

/**
 * Parses the VEVENTs of an iCalendar document. VTIMEZONE blocks are
 * skipped: TZIDs must be IANA names (or the common Windows ones), which the
 * runtime resolves itself.
 */
export function parseIcs(text: string, floatingZone = "UTC") {
  const events: ParsedIcsEvent[] = [];
  const skipped: IcsSkip[] = [];
  let current: ContentLine[] | null = null;
  let depth = 0;

  for (const raw of unfold(text)) {
    const line = raw.trim() ? parseContentLine(raw) : null;

    if (!line) continue;

    if (line.name === "BEGIN" && line.value.toUpperCase() === "VEVENT") {
      current = [];
      depth = 0;
    } else if (!current) {
      // Outside a VEVENT: the calendar's own properties and VTIMEZONEs.
    } else if (line.name === "BEGIN") {
      depth += 1;
    } else if (line.name === "END" && depth > 0) {
      depth -= 1;
    } else if (line.name === "END" && line.value.toUpperCase() === "VEVENT") {
      try {
        events.push(eventFromLines(current, floatingZone));
      } catch (error) {
        if (!(error instanceof UnsupportedEvent)) throw error;
        skipped.push({
          uid: current.find((item) => item.name === "UID")?.value ?? null,
          title:
            unescapeIcsText(
              current.find((item) => item.name === "SUMMARY")?.value ?? ""
            ) || null,
          reason: error.message,
        });
      }

      current = null;
    } else if (depth === 0 || line.name === "TRIGGER") {
      // Nested components only contribute their reminder triggers.
      current.push(line);
    }
  }

  return { events, skipped };
}
