import { apiPath, entityIdSchema, runTool } from "@open-workspace/core/module";
import type { McpToolRegistrar } from "@open-workspace/core/module";
import { z } from "zod";

import { calendarEditScopes } from "../shared/calendar";
import { CALENDAR_READ_SCOPE, CALENDAR_WRITE_SCOPE } from "../shared/module";
import {
  checkTimes,
  createEventSchema,
  updateEventFieldsSchema,
} from "./schemas";

const write = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const readOnly = { ...write, readOnlyHint: true, idempotentHint: true };

const rangeSchema = z.object({
  from: z.iso
    .datetime({ offset: true })
    .describe("Range start, ISO 8601 with offset."),
  to: z.iso
    .datetime({ offset: true })
    .describe("Range end (exclusive), at most 400 days after from."),
});

const eventPath = (id: string) => `/calendar/events/${encodeURIComponent(id)}`;

/**
 * The calendar as MCP tools. Each is registered through `tool(scope)` and
 * calls the module's own routes in-process (`api`), which check the
 * person's access again.
 */
export const registerCalendarTools: McpToolRegistrar = (tool, { api }) => {
  tool(CALENDAR_READ_SCOPE)(
    "list_calendars",
    {
      title: "List calendars",
      description:
        "List the user's calendars with their ids, colors and visibility.",
      annotations: readOnly,
    },
    () => runTool(() => api.json("/calendar/calendars"))
  );

  tool(CALENDAR_READ_SCOPE)(
    "list_calendar_events",
    {
      title: "List calendar events",
      description:
        "List event occurrences in a time range, with recurring events expanded. Times in the result are epoch milliseconds (UTC); eventId and occurrenceStart identify an occurrence for changes.",
      inputSchema: rangeSchema.extend({
        calendarId: entityIdSchema.optional(),
      }),
      annotations: readOnly,
    },
    (input) => runTool(() => api.json(apiPath("/calendar/events", input)))
  );

  tool(CALENDAR_WRITE_SCOPE)(
    "create_calendar_event",
    {
      title: "Create a calendar event",
      description:
        "Create an event. startsAt/endsAt accept ISO 8601 or epoch ms; all-day events use UTC midnights with an exclusive end. Guests are recorded on the event but not emailed.",
      inputSchema: createEventSchema,
      annotations: write,
    },
    (input) =>
      runTool(() =>
        api.json("/calendar/events", { method: "POST", json: input })
      )
  );

  tool(CALENDAR_WRITE_SCOPE)(
    "update_calendar_event",
    {
      title: "Update a calendar event",
      description:
        "Update an event or, for a recurring event, one occurrence, this and following, or the whole series.",
      inputSchema: updateEventFieldsSchema
        .extend({
          eventId: entityIdSchema.describe(
            "eventId of an occurrence from list_calendar_events."
          ),
        })
        .superRefine(checkTimes),
      annotations: write,
    },
    ({ eventId, ...input }) =>
      runTool(() =>
        api.json(eventPath(eventId), { method: "PATCH", json: input })
      )
  );

  tool(CALENDAR_WRITE_SCOPE)(
    "delete_calendar_event",
    {
      title: "Delete a calendar event",
      description:
        "Delete an event, or for a recurring event one occurrence, this and following, or the whole series.",
      inputSchema: z.object({
        eventId: entityIdSchema.describe(
          "eventId of an occurrence from list_calendar_events."
        ),
        scope: z.enum(calendarEditScopes).optional(),
        occurrenceStart: z.iso
          .datetime({ offset: true })
          .optional()
          .describe(
            "occurrenceStart of the occurrence; required for scope this or following."
          ),
      }),
      annotations: { ...write, destructiveHint: true },
    },
    ({ eventId, scope, occurrenceStart }) =>
      runTool(() =>
        api.json(apiPath(eventPath(eventId), { scope, occurrenceStart }), {
          method: "DELETE",
        })
      )
  );

  tool(CALENDAR_READ_SCOPE)(
    "get_free_busy",
    {
      title: "Get free/busy",
      description:
        "The user's merged busy intervals in a time range, across all calendars (free and cancelled events don't count).",
      inputSchema: rangeSchema,
      annotations: readOnly,
    },
    (input) => runTool(() => api.json(apiPath("/calendar/freebusy", input)))
  );

  tool(CALENDAR_READ_SCOPE)(
    "list_booking_types",
    {
      title: "List booking types",
      description:
        "The user's public booking page URL and booking types (link slug, duration, weekly hours, enabled).",
      annotations: readOnly,
    },
    () => runTool(() => api.json("/calendar/booking"))
  );

  tool(CALENDAR_READ_SCOPE)(
    "list_upcoming_bookings",
    {
      title: "List upcoming bookings",
      description:
        "Bookings guests made on the user's booking pages that haven't ended, with the guests' names, emails and notes. Times are epoch milliseconds (UTC).",
      annotations: readOnly,
    },
    () => runTool(() => api.json("/calendar/booking/bookings"))
  );

  tool(CALENDAR_WRITE_SCOPE)(
    "cancel_booking",
    {
      title: "Cancel a booking",
      description:
        "Cancel a booking: deletes it and its calendar event. The guest is not emailed; a booking.cancelled webhook is sent if one is set up.",
      inputSchema: z.object({
        bookingId: entityIdSchema.describe(
          "id of a booking from list_upcoming_bookings."
        ),
      }),
      annotations: { ...write, destructiveHint: true },
    },
    ({ bookingId }) =>
      runTool(() =>
        api.json(
          `/calendar/booking/bookings/${encodeURIComponent(bookingId)}/cancel`,
          { method: "POST" }
        )
      )
  );
};
