import { describe, expect, it } from "bun:test";

import {
  foldIcsLine,
  parseContentLine,
  parseIcs,
  serializeCalendar,
} from "../../worker/ics";
import { expandOccurrences } from "../../worker/recurrence";
import { row } from "./row";

const encoder = new TextEncoder();

describe("iCalendar text", () => {
  it("folds long lines at 75 octets without splitting characters", () => {
    const line = `DESCRIPTION:${"é".repeat(60)}${"x".repeat(40)}`;
    const folded = foldIcsLine(line);

    for (const part of folded.split("\r\n")) {
      expect(encoder.encode(part).length).toBeLessThanOrEqual(75);
    }

    expect(folded.replaceAll("\r\n ", "")).toBe(line);
  });

  it("round-trips series, exceptions, escaping, guests and all-day events", () => {
    const master = row({
      title: "Planning; budget, Q3",
      description: "Line one\nLine two \\ done",
      rrule: "FREQ=WEEKLY;BYDAY=MO,WE;COUNT=6",
      exdates: [Date.parse("2026-03-04T14:00:00Z")],
      reminders: [10],
      attendees: [
        {
          address: "ana@example.test",
          name: 'Ana "A" Díaz',
          role: "REQ-PARTICIPANT",
          partstat: "ACCEPTED",
        },
      ],
    });

    const override = row({
      id: "evt_override",
      recurrenceId: Date.parse("2026-03-09T13:00:00Z"),
      startsAt: Date.parse("2026-03-09T15:00:00Z"),
      endsAt: Date.parse("2026-03-09T16:00:00Z"),
      title: "Moved planning",
    });

    const allDay = row({
      id: "evt_holiday",
      uid: "holiday@example.test",
      allDay: true,
      title: "Holiday",
      startsAt: Date.parse("2026-07-03T00:00:00Z"),
      endsAt: Date.parse("2026-07-04T00:00:00Z"),
    });

    const text = serializeCalendar({
      name: "Work",
      events: [master, override, allDay],
    });

    expect(text).toMatch(/^BEGIN:VCALENDAR\r\n/u);
    expect(text).toContain("METHOD:PUBLISH");
    expect(text).toContain("BEGIN:VTIMEZONE\r\nTZID:America/New_York");
    expect(text).toContain("DTSTART;TZID=America/New_York:20260302T090000");
    expect(text).toContain("EXDATE;TZID=America/New_York:20260304T090000");
    expect(text).toContain(
      "RECURRENCE-ID;TZID=America/New_York:20260309T090000"
    );
    expect(text).toContain("DTSTART;VALUE=DATE:20260703");
    expect(text).toContain("SUMMARY:Planning\\; budget\\, Q3");
    expect(text).toContain("TRIGGER:-PT10M");
    expect(text.replaceAll("\r\n ", "")).toContain(
      'ATTENDEE;CN="Ana A Díaz";ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:ana@example.test'
    );
    expect(
      text.split("\r\n").every((line) => encoder.encode(line).length <= 75)
    ).toBe(true);

    const parsed = parseIcs(text);

    expect(parsed.skipped).toEqual([]);

    const key = (event: { uid: string; recurrenceId: number | null }) =>
      `${event.uid}/${event.recurrenceId}`;

    const back = new Map(parsed.events.map((event) => [key(event), event]));

    for (const original of [master, override, allDay]) {
      expect(back.get(key(original))).toMatchObject({
        title: original.title,
        description: original.description,
        startsAt: original.startsAt,
        endsAt: original.endsAt,
        allDay: original.allDay,
        rrule: original.rrule,
        exdates: original.exdates,
        reminders: original.reminders,
      });
    }

    expect(back.get(key(master))?.attendees).toEqual([
      {
        address: "ana@example.test",
        name: "Ana A Díaz",
        role: "REQ-PARTICIPANT",
        partstat: "ACCEPTED",
      },
    ]);

    const range = [
      Date.parse("2026-03-01T00:00:00Z"),
      Date.parse("2026-04-01T00:00:00Z"),
    ] as const;

    const reparsed = parsed.events.map((event, index) =>
      row({ ...event, id: `evt_${index}` })
    );

    expect(
      expandOccurrences(reparsed, ...range).map((item) => [
        item.startsAt,
        item.row.title,
      ])
    ).toEqual(
      expandOccurrences([master, override, allDay], ...range).map((item) => [
        item.startsAt,
        item.row.title,
      ])
    );
  });

  it("reports unsupported rules instead of importing them", () => {
    const parsed = parseIcs(
      [
        "BEGIN:VCALENDAR",
        "BEGIN:VEVENT",
        "UID:a@example.test",
        "SUMMARY:Second Tuesday",
        "DTSTART;TZID=Europe/Berlin:20260310T100000",
        "DTEND;TZID=Europe/Berlin:20260310T110000",
        "RRULE:FREQ=MONTHLY;BYDAY=TU;BYSETPOS=2",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:b@example.test",
        "SUMMARY:Daily",
        "DTSTART:20260310T090000Z",
        "DURATION:PT45M",
        "RRULE:FREQ=DAILY;UNTIL=20260320",
        "BEGIN:VALARM",
        "TRIGGER:-PT15M",
        "ACTION:DISPLAY",
        "END:VALARM",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:c@example.test",
        "SUMMARY:Windows zone",
        "DTSTART;TZID=W. Europe Standard Time:20260310T100000",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:d@example.test",
        "SUMMARY:Unknown zone",
        "DTSTART;TZID=Mars/Olympus:20260310T100000",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n")
    );

    expect(parsed.skipped).toEqual([
      {
        uid: "a@example.test",
        title: "Second Tuesday",
        reason: "Unsupported rule part BYSETPOS",
      },
      {
        uid: "d@example.test",
        title: "Unknown zone",
        reason: 'Unsupported time zone "Mars/Olympus"',
      },
    ]);
    expect(parsed.events).toMatchObject([
      {
        uid: "b@example.test",
        endsAt: Date.parse("2026-03-10T09:45:00Z"),
        rrule: "FREQ=DAILY;UNTIL=20260320T235959Z",
        timeZone: "UTC",
        reminders: [15],
      },
      {
        uid: "c@example.test",
        timeZone: "Europe/Berlin",
        startsAt: Date.parse("2026-03-10T09:00:00Z"),
      },
    ]);
  });

  it("uses the floating zone for times given without one", () => {
    const [event] = parseIcs(
      "BEGIN:VEVENT\r\nUID:f\r\nDTSTART:20260710T090000\r\nEND:VEVENT\r\n",
      "Asia/Tokyo"
    ).events;

    expect(event).toMatchObject({
      timeZone: "Asia/Tokyo",
      startsAt: Date.parse("2026-07-10T00:00:00Z"),
    });
  });
});

describe("ICS content lines", () => {
  // Regression: a lookahead regex split took ~20 s on this line (#16).
  it("splits parameters in linear time and keeps quoted separators", () => {
    const ics = (start: string, extra = "X-A:b") =>
      `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:a\r\n${start}\r\nDTEND:20261210T160000Z\r\n${extra}\r\nSUMMARY:x\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;

    const started = performance.now();

    parseIcs(ics("DTSTART:20261210T150000Z", `X${";".repeat(200_000)}:v`));
    expect(performance.now() - started).toBeLessThan(1000);

    const [event] = parseIcs(
      ics('DTSTART;X-NOTE="a; b: c";TZID=Europe/Berlin:20261210T160000')
    ).events;

    expect(event).toMatchObject({
      timeZone: "Europe/Berlin",
      startsAt: Date.parse("2026-12-10T15:00:00Z"),
    });
  });

  it("parses a line's name, parameters and value", () => {
    const line = parseContentLine(
      'attendee;CN="Doe; Jane";ROLE=CHAIR:mailto:jane@example.test'
    );

    expect(line?.name).toBe("ATTENDEE");
    expect(line?.params.get("CN")).toBe("Doe; Jane");
    expect(line?.params.get("ROLE")).toBe("CHAIR");
    expect(line?.value).toBe("mailto:jane@example.test");
    expect(parseContentLine("no colon here")).toBeNull();
  });
});
