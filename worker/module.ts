import { createDb } from "@open-workspace/core/module";
import type { WorkspaceModule } from "@open-workspace/core/module";
import { users } from "@open-workspace/core/schema";
import { eq } from "drizzle-orm";

import {
  CALENDAR_MODULE,
  calendarOauthScopes,
  calendarPermissions,
  calendarWebhookEvents,
} from "../shared/module";
import {
  ensureBookingHandle,
  listBookingTypes,
  pruneBookings,
} from "./booking";
import { createEvent } from "./events";
import { publicBookingRoutes } from "./public";
import { calendarAccountApi } from "./routes";
import { bookingTypes } from "./schema";

const HOUR = 3_600_000;

/** The Worker half: `Calendar()` points the generated Worker entry at this factory (../index.ts). */
export function calendar(): WorkspaceModule {
  return {
    name: CALENDAR_MODULE,
    accountApi: calendarAccountApi,
    // /book, for guests who aren't signed in; `Calendar()` lists the prefix.
    routes: publicBookingRoutes,
    permissions: calendarPermissions,
    oauthScopes: calendarOauthScopes,
    webhookEvents: calendarWebhookEvents,
    // Loaded with the first MCP request only.
    mcpTools: () =>
      import("./mcp").then((tools) => tools.registerCalendarTools),
    // Core's hourly cron: bookings are kept 30 days after they end.
    scheduled: (_controller, env) => pruneBookings(createDb(env.DB)),
    hooks: { seedDemo },
  };
}

/** The local demo: a weekly meeting, and a booking page with one type on. */
async function seedDemo(
  _env: Env,
  { db, userId }: { db: ReturnType<typeof createDb>; userId: string }
) {
  const monday = new Date();
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  monday.setUTCHours(15, 0, 0, 0);

  await createEvent(db, userId, {
    title: "Team sync",
    startsAt: monday.getTime(),
    endsAt: monday.getTime() + HOUR / 2,
    timeZone: "UTC",
    rrule: "FREQ=WEEKLY;BYDAY=MO,TH",
    reminders: [10],
  });

  await createEvent(db, userId, {
    title: "Quarterly planning",
    location: "Room 2",
    startsAt: monday.getTime() + 2 * 24 * HOUR - HOUR,
    endsAt: monday.getTime() + 2 * 24 * HOUR + HOUR,
    timeZone: "UTC",
  });

  const [type] = await listBookingTypes(db, userId, "UTC");

  const [user] = await db
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(eq(users.id, userId));

  if (user) await ensureBookingHandle(db, user);

  if (type) {
    await db
      .update(bookingTypes)
      .set({ enabled: true })
      .where(eq(bookingTypes.id, type.id));
  }
}
