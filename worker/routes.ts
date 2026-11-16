import {
  apiError,
  createDb,
  hashToken,
  oauthScope,
  randomToken,
  requireAuth,
  requirePermission,
  users,
  zValidator,
} from "@open-workspace/core/module";
import type { AppEnv } from "@open-workspace/core/module";
import { and, asc, count, eq } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";

import {
  CALENDAR_READ_SCOPE,
  CALENDAR_WRITE_SCOPE,
  MANAGE_CALENDARS,
  MANAGE_CALENDARS_SCOPE,
} from "../shared/module";
import {
  announceBooking,
  cancelBooking,
  createBookingType,
  deleteBookingType,
  ensureBookingHandle,
  listBookingTypes,
  ownBooking,
  setBookingHandle,
  upcomingBookings,
  updateBookingType,
} from "./booking";
import {
  calendarNotFound,
  calendarRows,
  calendarView,
  createCalendar,
  createEvent,
  deleteEvent,
  freeBusy,
  getEvent,
  importIcs,
  listCalendars,
  listOccurrences,
  ownCalendar,
  updateEvent,
} from "./events";
import type { Failure } from "./events";
import { serializeCalendar } from "./ics";
import { bookingHandles, bookingTypes, calendars } from "./schema";
import {
  bookingHandleSchema,
  bookingTypePatchSchema,
  calendarInputSchema,
  calendarPatchSchema,
  createBookingTypeSchema,
  createEventSchema,
  deleteEventQuerySchema,
  importSchema,
  rangeQuerySchema,
  timeZoneSchema,
  updateEventSchema,
} from "./schemas";

function failure(c: Context<AppEnv>, value: Failure) {
  const codes = {
    400: "BAD_REQUEST",
    404: "NOT_FOUND",
    409: "CONFLICT",
  } as const;

  return apiError(c, value.status, codes[value.status], value.message);
}

const notFound = (c: Context<AppEnv>, what: string) =>
  apiError(c, 404, "NOT_FOUND", `${what} not found`);

const defer = (c: Context<AppEnv>) => (task: Promise<unknown>) =>
  c.executionCtx.waitUntil(task);

function feedUrl(c: Context<AppEnv>, token: string) {
  return new URL(`/api/calendar-feeds/${token}.ics`, c.req.url).toString();
}

const icsHeaders = {
  "content-type": "text/calendar; charset=utf-8",
};

/**
 * The signed-in person's calendars and events, for the browser and,
 * through the MCP server, for apps. Every route declares the OAuth scope a
 * token needs, and every query is scoped to the person.
 */
const calendarRoutes = new Hono<AppEnv>()
  .use("*", requireAuth)
  .get("/calendars", oauthScope(CALENDAR_READ_SCOPE), async (c) => {
    const rows = await listCalendars(createDb(c.env.DB), c.get("user").id);

    return c.json({ ok: true as const, calendars: rows.map(calendarView) });
  })
  .post(
    "/calendars",
    oauthScope(CALENDAR_WRITE_SCOPE),
    zValidator("json", calendarInputSchema),
    async (c) => {
      const created = await createCalendar(
        createDb(c.env.DB),
        c.get("user").id,
        c.req.valid("json")
      );

      if (!created.ok) return failure(c, created);

      return c.json(
        { ok: true as const, calendar: calendarView(created.value) },
        201
      );
    }
  )
  .patch(
    "/calendars/:calendarId",
    oauthScope(CALENDAR_WRITE_SCOPE),
    zValidator("json", calendarPatchSchema),
    async (c) => {
      const [row] = await createDb(c.env.DB)
        .update(calendars)
        .set(c.req.valid("json"))
        .where(
          and(
            eq(calendars.id, c.req.param("calendarId")),
            eq(calendars.userId, c.get("user").id)
          )
        )
        .returning();

      if (!row) return notFound(c, "Calendar");

      return c.json({ ok: true as const, calendar: calendarView(row) });
    }
  )
  .delete(
    "/calendars/:calendarId",
    oauthScope(CALENDAR_WRITE_SCOPE),
    async (c) => {
      // Its events, and their bookings, go with it (foreign keys).
      const deleted = await createDb(c.env.DB)
        .delete(calendars)
        .where(
          and(
            eq(calendars.id, c.req.param("calendarId")),
            eq(calendars.userId, c.get("user").id)
          )
        )
        .returning({ id: calendars.id });

      if (!deleted.length) return notFound(c, "Calendar");

      return c.json({ ok: true as const });
    }
  )
  .post(
    "/calendars/:calendarId/feed",
    oauthScope(CALENDAR_WRITE_SCOPE),
    async (c) => {
      // A new token replaces the old one, whose URL stops working.
      const token = randomToken();

      const [row] = await createDb(c.env.DB)
        .update(calendars)
        .set({ feedTokenHash: await hashToken(token) })
        .where(
          and(
            eq(calendars.id, c.req.param("calendarId")),
            eq(calendars.userId, c.get("user").id)
          )
        )
        .returning();

      if (!row) return notFound(c, "Calendar");

      return c.json({ ok: true as const, feedUrl: feedUrl(c, token) });
    }
  )
  .delete(
    "/calendars/:calendarId/feed",
    oauthScope(CALENDAR_WRITE_SCOPE),
    async (c) => {
      const [row] = await createDb(c.env.DB)
        .update(calendars)
        .set({ feedTokenHash: null })
        .where(
          and(
            eq(calendars.id, c.req.param("calendarId")),
            eq(calendars.userId, c.get("user").id)
          )
        )
        .returning();

      if (!row) return notFound(c, "Calendar");

      return c.json({ ok: true as const });
    }
  )
  .post(
    "/calendars/:calendarId/import",
    oauthScope(CALENDAR_WRITE_SCOPE),
    zValidator("json", importSchema),
    async (c) => {
      const db = createDb(c.env.DB);
      const input = c.req.valid("json");

      const calendar = await ownCalendar(
        db,
        c.get("user").id,
        c.req.param("calendarId")
      );

      if (!calendar) return notFound(c, "Calendar");

      const report = await importIcs(
        db,
        calendar,
        input.ics,
        input.timeZone ?? "UTC"
      );

      return c.json({ ok: true as const, ...report });
    }
  )
  .get(
    "/calendars/:calendarId/export",
    oauthScope(CALENDAR_READ_SCOPE),
    async (c) => {
      const db = createDb(c.env.DB);

      const calendar = await ownCalendar(
        db,
        c.get("user").id,
        c.req.param("calendarId")
      );

      if (!calendar) return notFound(c, "Calendar");

      const text = serializeCalendar({
        name: calendar.name,
        events: await calendarRows(db, calendar),
      });

      return c.body(text, 200, {
        ...icsHeaders,
        "content-disposition": 'attachment; filename="calendar.ics"',
      });
    }
  )
  .get(
    "/events",
    oauthScope(CALENDAR_READ_SCOPE),
    zValidator("query", rangeQuerySchema),
    async (c) => {
      const occurrences = await listOccurrences(
        createDb(c.env.DB),
        c.get("user").id,
        c.req.valid("query")
      );

      return c.json({ ok: true as const, events: occurrences });
    }
  )
  .post(
    "/events",
    oauthScope(CALENDAR_WRITE_SCOPE),
    zValidator("json", createEventSchema),
    async (c) => {
      const created = await createEvent(
        createDb(c.env.DB),
        c.get("user").id,
        c.req.valid("json")
      );

      if (!created.ok) return failure(c, created);

      return c.json({ ok: true as const, event: created.value }, 201);
    }
  )
  .get("/events/:eventId", oauthScope(CALENDAR_READ_SCOPE), async (c) => {
    const event = await getEvent(
      createDb(c.env.DB),
      c.get("user").id,
      c.req.param("eventId")
    );

    if (!event) return notFound(c, "Event");

    return c.json({ ok: true as const, event });
  })
  .patch(
    "/events/:eventId",
    oauthScope(CALENDAR_WRITE_SCOPE),
    zValidator("json", updateEventSchema),
    async (c) => {
      const updated = await updateEvent(
        createDb(c.env.DB),
        c.get("user").id,
        c.req.param("eventId"),
        c.req.valid("json")
      );

      if (!updated.ok) return failure(c, updated);

      return c.json({ ok: true as const, event: updated.value });
    }
  )
  .delete(
    "/events/:eventId",
    oauthScope(CALENDAR_WRITE_SCOPE),
    zValidator("query", deleteEventQuerySchema),
    async (c) => {
      const deleted = await deleteEvent(
        createDb(c.env.DB),
        c.get("user").id,
        c.req.param("eventId"),
        c.req.valid("query")
      );

      if (!deleted.ok) return failure(c, deleted);

      return c.json({ ok: true as const });
    }
  )
  .get(
    "/freebusy",
    oauthScope(CALENDAR_READ_SCOPE),
    zValidator("query", rangeQuerySchema),
    async (c) => {
      const busy = await freeBusy(
        createDb(c.env.DB),
        c.get("user").id,
        c.req.valid("query")
      );

      return c.json({ ok: true as const, busy });
    }
  )
  .get(
    "/booking",
    oauthScope(CALENDAR_READ_SCOPE),
    zValidator("query", z.object({ timeZone: timeZoneSchema.optional() })),
    async (c) => {
      const db = createDb(c.env.DB);
      const user = c.get("user");

      // Starters before the handle: a handle marks the page as set up.
      const types = await listBookingTypes(
        db,
        user.id,
        c.req.valid("query").timeZone ?? "UTC"
      );

      const handle = await ensureBookingHandle(db, user);

      return c.json({
        ok: true as const,
        handle,
        url: new URL(`/book/${handle}`, c.req.url).toString(),
        types,
      });
    }
  )
  .post(
    "/booking/types",
    oauthScope(CALENDAR_WRITE_SCOPE),
    zValidator("json", createBookingTypeSchema),
    async (c) => {
      const db = createDb(c.env.DB);
      const input = c.req.valid("json");
      const userId = c.get("user").id;

      if (
        input.calendarId &&
        !(await ownCalendar(db, userId, input.calendarId))
      ) {
        return failure(c, calendarNotFound);
      }

      const created = await createBookingType(db, userId, input);

      if (!created.ok) return failure(c, created);

      return c.json({ ok: true as const, type: created.value }, 201);
    }
  )
  .patch(
    "/booking/types/:typeId",
    oauthScope(CALENDAR_WRITE_SCOPE),
    zValidator("json", bookingTypePatchSchema),
    async (c) => {
      const db = createDb(c.env.DB);
      const input = c.req.valid("json");
      const userId = c.get("user").id;

      if (
        input.calendarId &&
        !(await ownCalendar(db, userId, input.calendarId))
      ) {
        return failure(c, calendarNotFound);
      }

      const updated = await updateBookingType(
        db,
        userId,
        c.req.param("typeId"),
        input
      );

      if (!updated.ok) return failure(c, updated);

      return c.json({ ok: true as const, type: updated.value });
    }
  )
  .delete(
    "/booking/types/:typeId",
    oauthScope(CALENDAR_WRITE_SCOPE),
    async (c) => {
      const deleted = await deleteBookingType(
        createDb(c.env.DB),
        c.get("user").id,
        c.req.param("typeId")
      );

      if (!deleted) return notFound(c, "Booking type");

      return c.json({ ok: true as const });
    }
  )
  .get("/booking/bookings", oauthScope(CALENDAR_READ_SCOPE), async (c) => {
    const rows = await upcomingBookings(createDb(c.env.DB), c.get("user").id);

    return c.json({ ok: true as const, bookings: rows });
  })
  .post(
    "/booking/bookings/:bookingId/cancel",
    oauthScope(CALENDAR_WRITE_SCOPE),
    async (c) => {
      const db = createDb(c.env.DB);

      const booking = await ownBooking(
        db,
        c.get("user").id,
        c.req.param("bookingId")
      );

      const [type] = booking
        ? await db
            .select()
            .from(bookingTypes)
            .where(eq(bookingTypes.id, booking.bookingTypeId))
        : [];

      if (!booking || !type || !(await cancelBooking(db, booking))) {
        return notFound(c, "Booking");
      }

      announceBooking({ env: c.env, defer: defer(c) }, "cancelled", {
        booking,
        type,
        by: "host",
      });

      return c.json({ ok: true as const });
    }
  );

/**
 * A calendar's read-only feed, `/api/calendar-feeds/<token>.ics`, for
 * calendar apps that subscribe to it. The token is the only credential;
 * it works while its owner is active and until it is replaced or revoked.
 */
const feedRoutes = new Hono<AppEnv>().get("/:file", async (c) => {
  const file = c.req.param("file");
  const token = file.endsWith(".ics") ? file.slice(0, -4) : "";

  if (!token || token.length > 200) return c.text("Not found", 404);
  const db = createDb(c.env.DB);

  const [found] = await db
    .select({ calendar: calendars })
    .from(calendars)
    .innerJoin(users, eq(users.id, calendars.userId))
    .where(
      and(
        eq(calendars.feedTokenHash, await hashToken(token)),
        eq(users.status, "active")
      )
    );

  if (!found) return c.text("Not found", 404);

  const text = serializeCalendar({
    name: found.calendar.name,
    events: await calendarRows(db, found.calendar),
  });

  return c.body(text, 200, {
    ...icsHeaders,
    "cache-control": "private, max-age=300",
    "referrer-policy": "no-referrer",
  });
});

/**
 * Administration → Calendars: everyone's booking page address, and erasing
 * a person's calendar data, for members given "Manage calendars"
 * (administrators always are). Core leaves /api/admin/<section> of a
 * module to the module, so these routes check the permission themselves.
 */
const adminRoutes = new Hono<AppEnv>()
  .use(
    "/calendars",
    requireAuth,
    requirePermission(MANAGE_CALENDARS),
    oauthScope(MANAGE_CALENDARS_SCOPE)
  )
  .use(
    "/calendars/*",
    requireAuth,
    requirePermission(MANAGE_CALENDARS),
    oauthScope(MANAGE_CALENDARS_SCOPE)
  )
  .get("/calendars", async (c) => {
    const db = createDb(c.env.DB);

    const [people, owned] = await Promise.all([
      db
        .select({
          userId: users.id,
          name: users.name,
          status: users.status,
          handle: bookingHandles.handle,
        })
        .from(users)
        .leftJoin(bookingHandles, eq(bookingHandles.userId, users.id))
        .orderBy(asc(users.name)),
      db
        .select({ userId: calendars.userId, total: count() })
        .from(calendars)
        .groupBy(calendars.userId),
    ]);

    const totals = new Map(owned.map((row) => [row.userId, row.total]));

    return c.json({
      ok: true as const,
      people: people.map((person) => ({
        ...person,
        calendars: totals.get(person.userId) ?? 0,
      })),
      baseUrl: new URL("/book/", c.req.url).toString(),
    });
  })
  .put(
    "/calendars/:userId/handle",
    zValidator("json", bookingHandleSchema),
    async (c) => {
      const db = createDb(c.env.DB);
      const userId = c.req.param("userId");

      const [user] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, userId));

      if (!user) return notFound(c, "Person");

      if (!(await setBookingHandle(db, userId, c.req.valid("json").handle))) {
        return apiError(c, 409, "CONFLICT", "Someone else has this address");
      }

      return c.json({ ok: true as const });
    }
  )
  .delete("/calendars/:userId", async (c) => {
    // Calendars take their events and bookings with them; booking types
    // and the handle go too. Nothing of the person's calendar is left.
    const db = createDb(c.env.DB);
    const userId = c.req.param("userId");

    await db.batch([
      db.delete(bookingTypes).where(eq(bookingTypes.userId, userId)),
      db.delete(calendars).where(eq(calendars.userId, userId)),
      db.delete(bookingHandles).where(eq(bookingHandles.userId, userId)),
    ]);

    return c.json({ ok: true as const });
  });

/** Routes under /api: the browser's, and the MCP tools' backend. */
export const calendarAccountApi = new Hono<AppEnv>()
  .route("/calendar", calendarRoutes)
  .route("/calendar-feeds", feedRoutes)
  .route("/admin", adminRoutes);

/** The module's routes as the browser's typed client sees them. */
export const calendarBrowserApi = new Hono<AppEnv>().route(
  "/api",
  calendarAccountApi
);

export type CalendarAppType = typeof calendarBrowserApi;
