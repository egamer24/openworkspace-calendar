import { beforeAll, describe, expect, it } from "bun:test";

import {
  env,
  mcpAccessToken,
  useFreshWorkspace,
  worker,
} from "@open-workspace/core/testing";
import { z } from "zod";

import type {
  createEventSchema,
  updateEventSchema,
} from "../../worker/schemas";
import { bootstrapAdmin, call, member, origin, parsed } from "./people.ts";

useFreshWorkspace();

const HOUR = 3_600_000;
const from = Date.parse("2026-03-01T00:00:00Z");
const to = Date.parse("2026-04-01T00:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

let admin = { cookie: "", id: "" };
let sam = { cookie: "", id: "" };
let alex = { cookie: "", id: "" };

const calendarSchema = z.object({
  id: z.string(),
  name: z.string(),
  hasFeed: z.boolean(),
});

const eventSchema = z.object({
  id: z.string(),
  uid: z.string(),
  rrule: z.string().nullable(),
});

const occurrenceSchema = z.object({
  eventId: z.string(),
  seriesId: z.string().nullable(),
  occurrenceStart: z.number().nullable(),
  startsAt: z.number(),
  endsAt: z.number(),
  title: z.string(),
});

async function calendars(cookie: string) {
  return parsed(
    await call(cookie, "/api/calendar/calendars"),
    z.object({ calendars: z.array(calendarSchema) })
  ).calendars;
}

async function createEvent(
  cookie: string,
  json: z.input<typeof createEventSchema>
) {
  const reply = await call(cookie, "/api/calendar/events", {
    method: "POST",
    json,
  });

  expect(reply.status).toBe(201);

  return parsed(reply, z.object({ event: eventSchema })).event;
}

async function occurrences(cookie: string) {
  return parsed(
    await call(cookie, `/api/calendar/events?from=${from}&to=${to}`),
    z.object({ events: z.array(occurrenceSchema) })
  ).events;
}

const patchEvent = (
  cookie: string,
  id: string,
  json: z.input<typeof updateEventSchema>
) => call(cookie, `/api/calendar/events/${id}`, { method: "PATCH", json });

beforeAll(async () => {
  admin = await bootstrapAdmin();
  sam = await member(admin.cookie, "Sam Lee", "sam@example.test");
  alex = await member(admin.cookie, "Alex Kim", "alex@example.test");
});

describe("calendars and events", () => {
  it("make a Personal calendar on first use, once", async () => {
    const [first, again] = await Promise.all([
      calendars(sam.cookie),
      calendars(sam.cookie),
    ]);

    expect(first.map((item) => item.name)).toEqual(["Personal"]);
    expect(again).toEqual(first);
    expect(await calendars(sam.cookie)).toEqual(first);
  });

  it("keep everything to its owner", async () => {
    const [own] = await calendars(sam.cookie);

    const event = await createEvent(sam.cookie, {
      title: "Dentist",
      startsAt: "2026-03-10T09:00:00Z",
      endsAt: "2026-03-10T10:00:00Z",
      timeZone: "UTC",
    });

    // Alex sees nothing of Sam's and can't reach it by id.
    expect(await occurrences(alex.cookie)).toEqual([]);
    expect(
      (await call(alex.cookie, `/api/calendar/events/${event.id}`)).status
    ).toBe(404);
    expect(
      (await patchEvent(alex.cookie, event.id, { title: "Mine" })).status
    ).toBe(404);
    expect(
      (
        await call(alex.cookie, `/api/calendar/events/${event.id}`, {
          method: "DELETE",
        })
      ).status
    ).toBe(404);
    expect(
      (
        await call(alex.cookie, "/api/calendar/events", {
          method: "POST",
          json: {
            calendarId: own?.id,
            title: "Into Sam's calendar",
            startsAt: "2026-03-11T09:00:00Z",
            endsAt: "2026-03-11T10:00:00Z",
            timeZone: "UTC",
          },
        })
      ).status
    ).toBe(404);
    expect(
      (
        await call(alex.cookie, `/api/calendar/calendars/${own?.id}`, {
          method: "PATCH",
          json: { name: "x" },
        })
      ).status
    ).toBe(404);
    expect(
      (
        await call(alex.cookie, `/api/calendar/calendars/${own?.id}/feed`, {
          method: "POST",
        })
      ).status
    ).toBe(404);
    expect(
      (await call(alex.cookie, `/api/calendar/calendars/${own?.id}/export`))
        .status
    ).toBe(404);
    expect((await call("", "/api/calendar/calendars")).status).toBe(401);

    // Sam's own changes work.
    expect(
      (await patchEvent(sam.cookie, event.id, { title: "Dentist (moved)" }))
        .status
    ).toBe(200);
    expect((await occurrences(sam.cookie)).map((item) => item.title)).toEqual([
      "Dentist (moved)",
    ]);
    expect(
      (
        await call(sam.cookie, `/api/calendar/events/${event.id}`, {
          method: "DELETE",
        })
      ).status
    ).toBe(200);
    expect(await occurrences(sam.cookie)).toEqual([]);
  });

  it("refuse bad input", async () => {
    const base = {
      title: "x",
      startsAt: "2026-03-10T09:00:00Z",
      endsAt: "2026-03-10T10:00:00Z",
      timeZone: "UTC",
    };

    const refused = await Promise.all([
      call(sam.cookie, "/api/calendar/events", {
        method: "POST",
        json: { ...base, timeZone: "Mars/Base" },
      }),
      call(sam.cookie, "/api/calendar/events", {
        method: "POST",
        json: { ...base, rrule: "FREQ=HOURLY" },
      }),
      call(sam.cookie, "/api/calendar/events", {
        method: "POST",
        json: { ...base, endsAt: "2026-03-10T08:00:00Z" },
      }),
      call(sam.cookie, "/api/calendar/events", {
        method: "POST",
        json: { ...base, allDay: true },
      }),
      call(
        sam.cookie,
        `/api/calendar/events?from=${from}&to=${from + 401 * 24 * HOUR}`
      ),
    ]);

    expect(refused.map((reply) => reply.status)).toEqual([
      400, 400, 400, 400, 400,
    ]);
  });

  it("split a series for this-and-following edits, keeping 09:00 across DST", async () => {
    const created = await createEvent(sam.cookie, {
      title: "Daily",
      startsAt: "2026-03-02T14:00:00Z",
      endsAt: "2026-03-02T14:30:00Z",
      timeZone: "America/New_York",
      rrule: "FREQ=DAILY;COUNT=10",
    });

    const split = await patchEvent(sam.cookie, created.id, {
      scope: "following",
      occurrenceStart: "2026-03-05T14:00:00Z",
      title: "Daily (new)",
    });

    const next = parsed(split, z.object({ event: eventSchema })).event;

    expect(next.uid).not.toBe(created.uid);
    expect(next.rrule).toBe("FREQ=DAILY;COUNT=7");

    const list = await occurrences(sam.cookie);

    expect(list).toHaveLength(10);
    expect(list.slice(0, 3).every((item) => item.title === "Daily")).toBe(true);
    expect(list.slice(3).every((item) => item.title === "Daily (new)")).toBe(
      true
    );
    // DST starts on 8 March: 09:00 New York is 13:00 UTC from then on.
    expect(iso(list[9]?.startsAt ?? 0)).toBe("2026-03-11T13:00:00.000Z");

    const old = parsed(
      await call(sam.cookie, `/api/calendar/events/${created.id}`),
      z.object({ event: eventSchema })
    ).event;

    expect(old.rrule).toBe("FREQ=DAILY;UNTIL=20260305T135959Z");

    for (const id of [created.id, next.id]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- clean up for the next test
      await call(sam.cookie, `/api/calendar/events/${id}`, {
        method: "DELETE",
      });
    }
  });

  it("apply overrides, EXDATEs and series-wide shifts, and survive export and import", async () => {
    const created = await createEvent(sam.cookie, {
      title: "Weekly",
      startsAt: "2026-03-02T14:00:00Z",
      endsAt: "2026-03-02T15:00:00Z",
      timeZone: "America/New_York",
      rrule: "FREQ=WEEKLY;COUNT=4",
    });

    const second = Date.parse("2026-03-09T13:00:00Z");
    const third = Date.parse("2026-03-16T13:00:00Z");

    expect(
      (
        await patchEvent(sam.cookie, created.id, {
          scope: "this",
          occurrenceStart: second,
          startsAt: second + 2 * HOUR,
          endsAt: second + 3 * HOUR,
          title: "Moved",
        })
      ).status
    ).toBe(200);
    expect(
      (
        await call(
          sam.cookie,
          `/api/calendar/events/${created.id}?scope=this&occurrenceStart=${third}`,
          { method: "DELETE" }
        )
      ).status
    ).toBe(200);

    let list = await occurrences(sam.cookie);

    expect(list.map((item) => [iso(item.startsAt), item.title])).toEqual([
      ["2026-03-02T14:00:00.000Z", "Weekly"],
      ["2026-03-09T15:00:00.000Z", "Moved"],
      ["2026-03-23T13:00:00.000Z", "Weekly"],
    ]);
    expect(list[1]).toMatchObject({
      seriesId: created.id,
      occurrenceStart: second,
    });

    // Shift the whole series an hour later, from its last occurrence.
    const last = list[2];

    expect(
      (
        await patchEvent(sam.cookie, last?.eventId ?? "", {
          scope: "all",
          occurrenceStart: last?.occurrenceStart ?? undefined,
          startsAt: (last?.startsAt ?? 0) + HOUR,
          endsAt: (last?.endsAt ?? 0) + HOUR,
        })
      ).status
    ).toBe(200);
    list = await occurrences(sam.cookie);
    expect(list.map((item) => [iso(item.startsAt), item.title])).toEqual([
      ["2026-03-02T15:00:00.000Z", "Weekly"],
      ["2026-03-09T15:00:00.000Z", "Moved"],
      ["2026-03-23T14:00:00.000Z", "Weekly"],
    ]);

    expect(
      parsed(
        await call(sam.cookie, `/api/calendar/freebusy?from=${from}&to=${to}`),
        z.object({
          busy: z.array(z.object({ startsAt: z.number(), endsAt: z.number() })),
        })
      ).busy.map((interval) => iso(interval.startsAt))
    ).toEqual([
      "2026-03-02T15:00:00.000Z",
      "2026-03-09T15:00:00.000Z",
      "2026-03-23T14:00:00.000Z",
    ]);

    // Export, import into Alex's calendar, and compare occurrence by occurrence.
    const [own] = await calendars(sam.cookie);

    const exported = await call(
      sam.cookie,
      `/api/calendar/calendars/${own?.id}/export`
    );

    expect(exported.status).toBe(200);
    expect(String(exported.body)).toContain("RRULE:FREQ=WEEKLY;COUNT=4");

    const [target] = await calendars(alex.cookie);
    const importPath = `/api/calendar/calendars/${target?.id}/import`;

    const imported = await call(alex.cookie, importPath, {
      method: "POST",
      json: { ics: String(exported.body) },
    });

    expect(imported.body).toMatchObject({ imported: 2, skipped: [] });
    expect(
      (await occurrences(alex.cookie)).map((item) => [
        item.startsAt,
        item.endsAt,
        item.title,
      ])
    ).toEqual(list.map((item) => [item.startsAt, item.endsAt, item.title]));

    // A second import changes nothing; deleting the calendar takes its events.
    expect(
      (
        await call(alex.cookie, importPath, {
          method: "POST",
          json: { ics: String(exported.body) },
        })
      ).body
    ).toMatchObject({ imported: 0 });
    expect(
      (
        await call(alex.cookie, `/api/calendar/calendars/${target?.id}`, {
          method: "DELETE",
        })
      ).status
    ).toBe(200);
    expect(await occurrences(alex.cookie)).toEqual([]);
  });
});

describe("ICS feeds", () => {
  it("serve a calendar to anyone with the token, until it is replaced or revoked", async () => {
    const [own] = await calendars(sam.cookie);
    const feedPath = `/api/calendar/calendars/${own?.id}/feed`;

    const made = parsed(
      await call(sam.cookie, feedPath, { method: "POST" }),
      z.object({ feedUrl: z.string() })
    ).feedUrl;

    expect(made).toMatch(
      /^http:\/\/example\.test\/api\/calendar-feeds\/[\w-]{20,}\.ics$/u
    );
    expect((await calendars(sam.cookie))[0]?.hasFeed).toBe(true);
    // Only the hash is stored.
    const token = made.slice(made.lastIndexOf("/") + 1, -4);

    const stored = await env.DB.prepare(
      "SELECT feed_token_hash AS hash FROM calendar_calendars WHERE id = ?"
    )
      .bind(own?.id)
      .first<{ hash: string }>();

    expect(stored?.hash).not.toContain(token);

    const feed = await call("", new URL(made).pathname);

    expect(feed.status).toBe(200);
    expect(String(feed.body)).toContain("BEGIN:VCALENDAR");
    expect(String(feed.body)).toContain("SUMMARY:Weekly");

    for (const path of [
      `/api/calendar-feeds/${token.slice(0, -2)}xx.ics`,
      `/api/calendar-feeds/${token}`,
      "/api/calendar-feeds/.ics",
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one request at a time
      expect((await call("", path)).status).toBe(404);
    }

    // A new URL replaces the old one.
    const replaced = parsed(
      await call(sam.cookie, feedPath, { method: "POST" }),
      z.object({ feedUrl: z.string() })
    ).feedUrl;

    expect((await call("", new URL(made).pathname)).status).toBe(404);
    expect((await call("", new URL(replaced).pathname)).status).toBe(200);

    // A disabled owner's feed stops; it comes back when they're active again.
    await env.DB.prepare("UPDATE users SET status = 'disabled' WHERE id = ?")
      .bind(sam.id)
      .run();
    expect((await call("", new URL(replaced).pathname)).status).toBe(404);
    await env.DB.prepare("UPDATE users SET status = 'active' WHERE id = ?")
      .bind(sam.id)
      .run();
    expect((await call("", new URL(replaced).pathname)).status).toBe(200);

    expect(
      (await call(sam.cookie, feedPath, { method: "DELETE" })).status
    ).toBe(200);
    expect((await call("", new URL(replaced).pathname)).status).toBe(404);
    expect((await calendars(sam.cookie))[0]?.hasFeed).toBe(false);
  });
});

describe("OAuth scopes", () => {
  it("let a read token read and a write token write", async () => {
    const read = await mcpAccessToken(sam.cookie, { scope: "calendar.read" });

    const both = await mcpAccessToken(sam.cookie, {
      scope: "calendar.read calendar.write",
    });

    const event = {
      title: "From an app",
      startsAt: "2026-03-20T09:00:00Z",
      endsAt: "2026-03-20T10:00:00Z",
      timeZone: "UTC",
    };

    const readBearer = `Bearer ${read.accessToken}`;
    const writeBearer = `Bearer ${both.accessToken}`;

    expect(
      (await call(readBearer, `/api/calendar/events?from=${from}&to=${to}`))
        .status
    ).toBe(200);
    expect(
      (
        await call(readBearer, "/api/calendar/events", {
          method: "POST",
          json: event,
        })
      ).status
    ).toBe(403);
    expect(
      (
        await call(writeBearer, "/api/calendar/events", {
          method: "POST",
          json: event,
        })
      ).status
    ).toBe(201);
    expect((await call(readBearer, "/api/admin/calendars")).status).toBe(403);

    const tools = async (token: string) => {
      const response = await worker.fetch(
        new Request(`${origin}/mcp`, {
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/list",
            params: {},
          }),
        })
      );

      const text = await response.text();

      return [...text.matchAll(/"name":"([a-z_]+)"/gu)].map(
        (match) => match[1]
      );
    };

    const readTools = await tools(read.accessToken);

    expect(readTools).toContain("list_calendar_events");
    expect(readTools).toContain("get_free_busy");
    expect(readTools).not.toContain("create_calendar_event");
    expect(await tools(both.accessToken)).toContain("create_calendar_event");
  });
});

describe("administration", () => {
  it("is for people allowed to manage calendars", async () => {
    expect((await call(sam.cookie, "/api/admin/calendars")).status).toBe(403);
    expect(
      (
        await call(sam.cookie, `/api/admin/calendars/${alex.id}/handle`, {
          method: "PUT",
          json: { handle: "alex" },
        })
      ).status
    ).toBe(403);
    expect(
      (
        await call(sam.cookie, `/api/admin/calendars/${alex.id}`, {
          method: "DELETE",
        })
      ).status
    ).toBe(403);
  });

  it("changes booking page addresses", async () => {
    const set = (userId: string, handle: string) =>
      call(admin.cookie, `/api/admin/calendars/${userId}/handle`, {
        method: "PUT",
        json: { handle },
      });

    expect((await set(sam.id, "sam")).status).toBe(200);
    expect((await set(alex.id, "sam")).status).toBe(409);
    expect((await set(alex.id, "manage")).status).toBe(400);
    expect((await set(alex.id, "x")).status).toBe(400);
    expect((await set("usr_nobody", "nobody")).status).toBe(404);

    const { people } = parsed(
      await call(admin.cookie, "/api/admin/calendars"),
      z.object({
        people: z.array(
          z.object({
            userId: z.string(),
            handle: z.string().nullable(),
            calendars: z.number(),
          })
        ),
      })
    );

    expect(people.find((person) => person.userId === sam.id)).toMatchObject({
      handle: "sam",
      calendars: 1,
    });
  });

  it("deletes a person's calendar data, and so does deleting the person", async () => {
    const count = async (userId: string) => {
      const row = await env.DB.prepare(
        `SELECT
           (SELECT count(*) FROM calendar_calendars WHERE user_id = ?1) +
           (SELECT count(*) FROM calendar_events WHERE user_id = ?1) +
           (SELECT count(*) FROM calendar_booking_types WHERE user_id = ?1) +
           (SELECT count(*) FROM calendar_booking_handles WHERE user_id = ?1) AS total`
      )
        .bind(userId)
        .first<{ total: number }>();

      return row?.total ?? 0;
    };

    expect(await count(sam.id)).toBeGreaterThan(2);
    expect(
      (
        await call(admin.cookie, `/api/admin/calendars/${sam.id}`, {
          method: "DELETE",
        })
      ).status
    ).toBe(200);
    expect(await count(sam.id)).toBe(0);

    // Core has no "delete person" yet; if a person's row goes, the foreign
    // keys take their calendar data with it.
    const gone = "usr_gone";
    const now = Date.now();

    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO users (id, name, status) VALUES (?, 'Gone', 'active')"
      ).bind(gone),
      env.DB.prepare(
        "INSERT INTO calendar_calendars (id, user_id, name, color) VALUES ('cal_gone', ?, 'Gone', '#000000')"
      ).bind(gone),
      env.DB.prepare(
        `INSERT INTO calendar_events (id, user_id, calendar_id, uid, title, starts_at, ends_at, time_zone, updated_at)
         VALUES ('evt_gone', ?, 'cal_gone', 'gone@test', 'Gone', ?, ?, 'UTC', ?)`
      ).bind(gone, now, now + HOUR, now),
      env.DB.prepare(
        "INSERT INTO calendar_booking_handles (user_id, handle) VALUES (?, 'gone-person')"
      ).bind(gone),
      env.DB.prepare(
        `INSERT INTO calendar_booking_types (id, user_id, slug, name, duration_minutes, time_zone, slot_interval_minutes, updated_at)
         VALUES ('bkt_gone', ?, 'x', 'X', 30, 'UTC', 30, ?)`
      ).bind(gone, now),
    ]);
    expect(await count(gone)).toBe(4);
    await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(gone).run();
    expect(await count(gone)).toBe(0);
  });
});
