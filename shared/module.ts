import type {
  PermissionDefinition,
  WebhookEventDeclaration,
} from "@open-workspace/core/shared";

/**
 * The module's id, repeated by its three halves: `Calendar()` (its
 * migrations are recorded as `modules/calendar/…`, so it never changes),
 * the Worker's `WorkspaceModule.name` and the browser's `ClientModule.name`.
 */
export const CALENDAR_MODULE = "calendar";

/** Where the app lives in the browser. */
export const CALENDAR_PATH = "/calendar";

/** Public booking pages, served by the Worker to anyone (worker/public.ts). */
export const BOOKING_PATH = "/book";

/** What an app (an MCP client) may do with the person's own calendars. */
export const CALENDAR_READ_SCOPE = "calendar.read";
export const CALENDAR_WRITE_SCOPE = "calendar.write";

/** The scopes as the consent screen lists them. An app that asks for nothing may read. */
export const calendarOauthScopes = {
  group: "calendar",
  title: "Calendar",
  scopes: [
    {
      id: CALENDAR_READ_SCOPE,
      label: "See your calendars, events, free/busy and bookings",
      byDefault: true,
    },
    {
      id: CALENDAR_WRITE_SCOPE,
      label:
        "Create, change and delete your calendars, events and booking pages, and cancel bookings",
    },
  ],
};

/**
 * Lets a member change anyone's booking page address and delete a
 * person's calendar data, under Administration → Calendars.
 */
export const MANAGE_CALENDARS = "manage_calendars";

/** The OAuth scope that hands an app MANAGE_CALENDARS. */
export const MANAGE_CALENDARS_SCOPE = "admin.calendars";

export const calendarPermissions: PermissionDefinition[] = [
  {
    id: MANAGE_CALENDARS,
    label: "Manage calendars",
    description:
      "Change anyone's booking page address, and delete a person's calendars, events and bookings.",
    scope: MANAGE_CALENDARS_SCOPE,
  },
];

export const BOOKING_CREATED_EVENT = "booking.created";
export const BOOKING_CANCELLED_EVENT = "booking.cancelled";

/**
 * Sent instead of the confirmation emails the module cannot send: a
 * webhook can mail the guest or notify the host.
 */
export const calendarWebhookEvents = {
  [BOOKING_CREATED_EVENT]: {
    label: "Booking made",
    description:
      "When a guest books time on a booking page or moves a booking, with the guest's name, email and notes.",
  },
  [BOOKING_CANCELLED_EVENT]: {
    label: "Booking cancelled",
    description:
      "When the guest or the host cancels a booking, with the guest's name and email.",
  },
} satisfies Record<string, WebhookEventDeclaration>;
