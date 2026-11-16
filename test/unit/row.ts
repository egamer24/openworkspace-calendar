import type { CalendarEventRecord } from "../../worker/schema";

/** A stored event row: a 09:00 New York standup unless overridden. */
export function row(
  overrides: Partial<CalendarEventRecord>
): CalendarEventRecord {
  return {
    id: "evt_test",
    userId: "usr_test",
    calendarId: "cal_test",
    uid: "test@example.test",
    recurrenceId: null,
    title: "Standup",
    description: "",
    location: "",
    startsAt: Date.parse("2026-03-02T14:00:00Z"),
    endsAt: Date.parse("2026-03-02T14:30:00Z"),
    timeZone: "America/New_York",
    allDay: false,
    status: "confirmed",
    transparency: "busy",
    sequence: 0,
    rrule: null,
    exdates: [],
    reminders: [],
    organizer: null,
    attendees: [],
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

export const iso = (ms: number) => new Date(ms).toISOString();
