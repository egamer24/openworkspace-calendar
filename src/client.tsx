import type { ClientModule } from "@open-workspace/core/ui";
import { CalendarDays } from "lucide-react";
import { lazy } from "react";

import {
  CALENDAR_MODULE,
  CALENDAR_PATH,
  calendarWebhookEvents,
  MANAGE_CALENDARS,
} from "../shared/module";

/**
 * The calendar's part of the browser app; `Calendar()` points the build
 * here. The entry stays light: each screen is its own lazy chunk. The
 * public booking pages aren't here: the Worker serves them (worker/public.ts).
 */
const calendar: ClientModule = {
  name: CALENDAR_MODULE,
  app: { label: "Calendar", Icon: CalendarDays, path: CALENDAR_PATH },
  routes: [
    {
      path: CALENDAR_PATH,
      Component: lazy(() =>
        import("./calendar-page").then((module) => ({
          default: module.CalendarPage,
        }))
      ),
    },
  ],
  admin: [
    {
      id: "calendars",
      label: "Calendars",
      Icon: CalendarDays,
      permission: MANAGE_CALENDARS,
      title: "Calendars",
      description:
        "Everyone's booking page address, and deleting a person's calendar data.",
      Component: lazy(() =>
        import("./calendar-admin").then((module) => ({
          default: module.CalendarAdmin,
        }))
      ),
    },
  ],
  webhookEvents: calendarWebhookEvents,
};

export default calendar;
