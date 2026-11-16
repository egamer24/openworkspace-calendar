import { apiFetch } from "@open-workspace/core/ui";
import type { SuccessfulResponse } from "@open-workspace/core/ui";
import { hc } from "hono/client";

import type { CalendarAppType } from "../worker/routes";

/** Typed client for the module's routes; `apiFetch` keeps D1 reads consistent with this tab's writes. */
export const calendarApi = hc<CalendarAppType>(window.location.origin, {
  fetch: apiFetch,
});

export const routes = calendarApi.api.calendar;

/** Query keys the screens share; everything under "calendar" refreshes together. */
export const calendarKeys = {
  all: ["calendar"] as const,
  calendars: ["calendar", "calendars"] as const,
  events: ["calendar", "events"] as const,
  booking: ["calendar", "booking"] as const,
  bookings: ["calendar", "booking", "bookings"] as const,
  admin: ["admin", "calendars"] as const,
};

export type CalendarItem = SuccessfulResponse<
  Awaited<ReturnType<typeof routes.calendars.$get>>
>["calendars"][number];

export type CalendarOccurrence = SuccessfulResponse<
  Awaited<ReturnType<typeof routes.events.$get>>
>["events"][number];

export type BookingType = SuccessfulResponse<
  Awaited<ReturnType<typeof routes.booking.$get>>
>["types"][number];

export const browserTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** A native select, styled like Input. */
export const selectClass =
  "border-input bg-surface dark:bg-input/20 focus-visible:border-ring focus-visible:ring-ring/35 h-9 w-full min-w-0 rounded-md border px-2.5 text-sm outline-none focus-visible:ring-3";

/** Copies `text`, or shows it when the clipboard is refused. */
export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);

    return true;
  } catch {
    return false;
  }
}
