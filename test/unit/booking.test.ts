import { describe, expect, it } from "bun:test";

import {
  computeSlots,
  formatSlotTime,
  groupSlotsByDay,
  isValidBookingHandle,
} from "../../shared/booking";
import type { BookingRules } from "../../shared/booking";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const allWeek = (["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const).map(
  (day) => ({ day, start: 0, end: 1440 })
);

function rules(overrides: Partial<BookingRules>): BookingRules {
  return {
    timeZone: "America/New_York",
    durationMinutes: 60,
    slotIntervalMinutes: 60,
    bufferBeforeMinutes: 0,
    bufferAfterMinutes: 0,
    minimumNoticeMinutes: 0,
    maxDaysAhead: 365,
    dailyCap: null,
    weeklyHours: [],
    dateOverrides: [],
    ...overrides,
  };
}

const iso = (values: number[]) =>
  values.map((value) => new Date(value).toISOString());

const NOW = Date.parse("2026-01-01T00:00:00Z");

describe("slot computation", () => {
  it("skips the missing hour when DST starts", () => {
    // Sunday 8 March 2026, New York jumps from 02:00 EST to 03:00 EDT.
    const slots = computeSlots({
      rules: rules({ weeklyHours: [{ day: "SU", start: 0, end: 6 * 60 }] }),
      busy: [],
      bookedStarts: [],
      now: NOW,
      from: Date.parse("2026-03-08T00:00:00Z"),
      to: Date.parse("2026-03-09T00:00:00Z"),
    });

    expect(iso(slots)).toEqual([
      "2026-03-08T05:00:00.000Z", // 00:00 EST
      "2026-03-08T06:00:00.000Z", // 01:00 EST
      "2026-03-08T07:00:00.000Z", // 03:00 EDT
      "2026-03-08T08:00:00.000Z", // 04:00 EDT
      "2026-03-08T09:00:00.000Z", // 05:00 EDT
    ]);
  });

  it("offers the repeated hour twice when DST ends", () => {
    // Sunday 1 November 2026, 02:00 EDT falls back to 01:00 EST.
    const slots = computeSlots({
      rules: rules({ weeklyHours: [{ day: "SU", start: 0, end: 3 * 60 }] }),
      busy: [],
      bookedStarts: [],
      now: NOW,
      from: Date.parse("2026-11-01T00:00:00Z"),
      to: Date.parse("2026-11-02T00:00:00Z"),
    });

    expect(iso(slots)).toEqual([
      "2026-11-01T04:00:00.000Z", // 00:00 EDT
      "2026-11-01T05:00:00.000Z", // 01:00 EDT
      "2026-11-01T06:00:00.000Z", // 01:00 EST
      "2026-11-01T07:00:00.000Z", // 02:00 EST
    ]);
  });

  it("keeps wall-clock hours on both sides of a DST change", () => {
    const slots = computeSlots({
      rules: rules({
        weeklyHours: [{ day: "FR", start: 9 * 60, end: 10 * 60 }],
      }),
      busy: [],
      bookedStarts: [],
      now: NOW,
      from: Date.parse("2026-03-01T00:00:00Z"),
      to: Date.parse("2026-03-15T00:00:00Z"),
    });

    expect(iso(slots)).toEqual([
      "2026-03-06T14:00:00.000Z",
      "2026-03-13T13:00:00.000Z",
    ]);
  });

  it("pads busy time with the buffers", () => {
    const slots = computeSlots({
      rules: rules({
        timeZone: "UTC",
        durationMinutes: 30,
        slotIntervalMinutes: 30,
        bufferBeforeMinutes: 15,
        bufferAfterMinutes: 15,
        weeklyHours: [{ day: "MO", start: 9 * 60, end: 12 * 60 }],
      }),
      busy: [
        {
          startsAt: Date.parse("2026-03-02T10:00:00Z"),
          endsAt: Date.parse("2026-03-02T11:00:00Z"),
        },
      ],
      bookedStarts: [],
      now: NOW,
      from: Date.parse("2026-03-02T00:00:00Z"),
      to: Date.parse("2026-03-03T00:00:00Z"),
    });

    expect(iso(slots)).toEqual([
      "2026-03-02T09:00:00.000Z",
      "2026-03-02T11:30:00.000Z",
    ]);
  });

  it("respects minimum notice and the horizon", () => {
    const now = Date.parse("2026-03-02T09:10:00Z");

    const slots = computeSlots({
      rules: rules({
        timeZone: "UTC",
        minimumNoticeMinutes: 120,
        maxDaysAhead: 1,
        weeklyHours: allWeek,
      }),
      busy: [],
      bookedStarts: [],
      now,
      from: now - DAY,
      to: now + 5 * DAY,
    });

    expect(new Date(slots[0] ?? 0).toISOString()).toBe(
      "2026-03-02T12:00:00.000Z"
    );
    expect(new Date(slots.at(-1) ?? 0).toISOString()).toBe(
      "2026-03-03T09:00:00.000Z"
    );
  });

  it("closes a day once its cap is reached, counted in the host's zone", () => {
    const input = {
      rules: rules({
        timeZone: "Asia/Tokyo",
        dailyCap: 1,
        weeklyHours: allWeek,
      }),
      busy: [],
      now: NOW,
      from: Date.parse("2026-03-01T15:00:00Z"), // 2 March 00:00 Tokyo
      to: Date.parse("2026-03-03T15:00:00Z"),
    };

    // 23:00 UTC on 1 March is 08:00 on 2 March in Tokyo.
    const capped = computeSlots({
      ...input,
      bookedStarts: [Date.parse("2026-03-01T23:00:00Z")],
    });

    expect(
      groupSlotsByDay(capped, "Asia/Tokyo").map((day) => day.date)
    ).toEqual(["2026-03-03"]);
    expect(
      groupSlotsByDay(
        computeSlots({ ...input, bookedStarts: [] }),
        "Asia/Tokyo"
      ).map((day) => day.date)
    ).toEqual(["2026-03-02", "2026-03-03"]);
  });

  it("applies date overrides and blackout days", () => {
    const slots = computeSlots({
      rules: rules({
        timeZone: "UTC",
        weeklyHours: [
          { day: "MO", start: 9 * 60, end: 11 * 60 },
          { day: "TU", start: 9 * 60, end: 11 * 60 },
        ],
        dateOverrides: [
          { date: "2026-03-02", ranges: [] },
          { date: "2026-03-03", ranges: [{ start: 14 * 60, end: 15 * 60 }] },
        ],
      }),
      busy: [],
      bookedStarts: [],
      now: NOW,
      from: Date.parse("2026-03-02T00:00:00Z"),
      to: Date.parse("2026-03-04T00:00:00Z"),
    });

    expect(iso(slots)).toEqual(["2026-03-03T14:00:00.000Z"]);
  });
});

describe("guest time zone display", () => {
  it("groups and labels slots in the guest's zone", () => {
    const slot = Date.parse("2026-03-10T23:30:00Z");

    expect(groupSlotsByDay([slot], "Asia/Tokyo")).toEqual([
      { date: "2026-03-11", slots: [slot] },
    ]);
    expect(groupSlotsByDay([slot], "America/Los_Angeles")).toEqual([
      { date: "2026-03-10", slots: [slot] },
    ]);
    expect(formatSlotTime(slot, "Asia/Tokyo", "en-US")).toBe("8:30 AM");
    expect(formatSlotTime(slot, "America/Los_Angeles", "en-US")).toBe(
      "4:30 PM"
    );
  });
});

describe("handles", () => {
  it("takes 3-40 lowercase letters, digits and dashes, but not reserved words", () => {
    expect(isValidBookingHandle("sam")).toBe(true);
    expect(isValidBookingHandle("sam-lee-2")).toBe(true);
    expect(isValidBookingHandle("ab")).toBe(false);
    expect(isValidBookingHandle("-sam")).toBe(false);
    expect(isValidBookingHandle("Sam")).toBe(false);
    expect(isValidBookingHandle("manage")).toBe(false);
  });
});
