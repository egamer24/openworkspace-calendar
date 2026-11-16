import { describe, expect, it } from "bun:test";

import {
  formatRecurrenceRule,
  parseRecurrenceRule,
  zonedToUtc,
} from "../../shared/calendar";
import { busyIntervals, expandOccurrences } from "../../worker/recurrence";
import { iso, row } from "./row";

describe("recurrence expansion", () => {
  it("keeps the wall-clock time across a DST change", () => {
    // 09:00 New York on Monday 2 March 2026; DST starts on 8 March.
    const occurrences = expandOccurrences(
      [row({ rrule: "FREQ=WEEKLY;COUNT=3" })],
      Date.parse("2026-03-01T00:00:00Z"),
      Date.parse("2026-04-01T00:00:00Z")
    );

    expect(occurrences.map((item) => iso(item.startsAt))).toEqual([
      "2026-03-02T14:00:00.000Z",
      "2026-03-09T13:00:00.000Z",
      "2026-03-16T13:00:00.000Z",
    ]);
    expect(
      occurrences.every((item) => item.endsAt - item.startsAt === 30 * 60_000)
    ).toBe(true);
  });

  it("expands all-day events by date whatever the event's zone", () => {
    const occurrences = expandOccurrences(
      [
        row({
          allDay: true,
          timeZone: "Pacific/Auckland",
          startsAt: Date.parse("2026-04-03T00:00:00Z"),
          endsAt: Date.parse("2026-04-04T00:00:00Z"),
          rrule: "FREQ=DAILY;COUNT=3",
        }),
      ],
      Date.parse("2026-04-04T00:00:00Z"),
      Date.parse("2026-04-10T00:00:00Z")
    );

    // Auckland leaves DST on 5 April; the dates must not move.
    expect(occurrences.map((item) => iso(item.startsAt))).toEqual([
      "2026-04-04T00:00:00.000Z",
      "2026-04-05T00:00:00.000Z",
    ]);
  });

  it("supports BYDAY ordinals, BYMONTHDAY, UNTIL and EXDATEs", () => {
    const lastFriday = expandOccurrences(
      [
        row({
          rrule: "FREQ=MONTHLY;BYDAY=-1FR;COUNT=2",
          startsAt: Date.parse("2026-01-30T15:00:00Z"),
          endsAt: Date.parse("2026-01-30T16:00:00Z"),
        }),
      ],
      Date.parse("2026-01-01T00:00:00Z"),
      Date.parse("2026-12-01T00:00:00Z")
    );

    expect(lastFriday.map((item) => iso(item.startsAt).slice(0, 10))).toEqual([
      "2026-01-30",
      "2026-02-27",
    ]);

    const monthDays = expandOccurrences(
      [
        row({
          rrule: "FREQ=MONTHLY;BYMONTHDAY=1,15;UNTIL=20260415T000000Z",
          startsAt: Date.parse("2026-03-01T14:00:00Z"),
          endsAt: Date.parse("2026-03-01T15:00:00Z"),
          exdates: [Date.parse("2026-03-15T13:00:00Z")],
        }),
      ],
      Date.parse("2026-01-01T00:00:00Z"),
      Date.parse("2026-12-01T00:00:00Z")
    );

    expect(monthDays.map((item) => iso(item.startsAt))).toEqual([
      "2026-03-01T14:00:00.000Z",
      "2026-04-01T13:00:00.000Z",
    ]);
  });

  it("lets an override replace its occurrence", () => {
    const series = row({ rrule: "FREQ=DAILY;COUNT=3" });
    const second = Date.parse("2026-03-03T14:00:00Z");

    const moved = row({
      id: "evt_moved",
      recurrenceId: second,
      startsAt: second + 3_600_000,
      endsAt: second + 5_400_000,
      title: "Moved",
    });

    const occurrences = expandOccurrences(
      [series, moved],
      Date.parse("2026-03-01T00:00:00Z"),
      Date.parse("2026-03-10T00:00:00Z")
    );

    expect(
      occurrences.map((item) => [iso(item.startsAt), item.row.title])
    ).toEqual([
      ["2026-03-02T14:00:00.000Z", "Standup"],
      ["2026-03-03T15:00:00.000Z", "Moved"],
      ["2026-03-04T14:00:00.000Z", "Standup"],
    ]);
  });

  it("merges busy time and ignores free and cancelled events", () => {
    const at = (time: string) => Date.parse(`2026-03-02T${time}:00Z`);

    const busy = busyIntervals(
      [
        row({ id: "a", startsAt: at("09:00"), endsAt: at("10:00") }),
        row({ id: "b", startsAt: at("09:30"), endsAt: at("11:00") }),
        row({
          id: "c",
          startsAt: at("12:00"),
          endsAt: at("13:00"),
          transparency: "free",
        }),
        row({
          id: "d",
          startsAt: at("14:00"),
          endsAt: at("15:00"),
          status: "cancelled",
        }),
      ],
      at("00:00"),
      at("23:00")
    );

    expect(busy).toEqual([{ startsAt: at("09:00"), endsAt: at("11:00") }]);
  });
});

describe("time zones", () => {
  it("resolves skipped and repeated wall-clock times as RFC 5545 says", () => {
    // 02:30 doesn't exist in New York on 8 March 2026: the later offset.
    expect(
      iso(
        zonedToUtc(
          { year: 2026, month: 3, day: 8, hour: 2, minute: 30, second: 0 },
          "America/New_York"
        )
      )
    ).toBe("2026-03-08T07:30:00.000Z");
    // 01:30 happens twice on 1 November 2026: the first one (EDT).
    expect(
      iso(
        zonedToUtc(
          { year: 2026, month: 11, day: 1, hour: 1, minute: 30, second: 0 },
          "America/New_York"
        )
      )
    ).toBe("2026-11-01T05:30:00.000Z");
  });
});

describe("rule parsing", () => {
  it("normalizes the supported subset and rejects the rest", () => {
    const parsed = parseRecurrenceRule(
      "rrule:freq=weekly;interval=2;byday=MO,WE;count=4"
    );

    expect(parsed).toEqual({
      rule: { freq: "WEEKLY", interval: 2, byDay: ["MO", "WE"], count: 4 },
    });
    expect("rule" in parsed && formatRecurrenceRule(parsed.rule)).toBe(
      "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=4"
    );
    expect(parseRecurrenceRule("FREQ=HOURLY")).toEqual({
      error: 'Unsupported FREQ "HOURLY"',
    });
    expect(parseRecurrenceRule("FREQ=WEEKLY;BYDAY=2TU")).toEqual({
      error: "BYDAY ordinals need a monthly or yearly rule",
    });
    expect(
      parseRecurrenceRule("FREQ=DAILY;COUNT=2;UNTIL=20260101T000000Z")
    ).toEqual({
      error: "COUNT and UNTIL cannot both be set",
    });
    expect(parseRecurrenceRule("FREQ=MONTHLY;BYSETPOS=2")).toEqual({
      error: "Unsupported rule part BYSETPOS",
    });
  });
});
