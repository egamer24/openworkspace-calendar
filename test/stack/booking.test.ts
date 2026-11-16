import { beforeAll, describe, expect, it } from "bun:test";

import {
  env,
  hooks,
  useFreshWorkspace,
  worker,
} from "@open-workspace/core/testing";
import { z } from "zod";

import { bootstrapAdmin, call, member, origin, parsed } from "./people.ts";

useFreshWorkspace();

const MINUTE = 60_000;
const DAY = 86_400_000;

const allWeek = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"].map((day) => ({
  day,
  start: 0,
  end: 1440,
}));

let sam = { cookie: "", id: "" };
let handle = "";

/** A page of the public booking site, as a guest's browser asks for it. */
async function visit(
  path: string,
  init: {
    form?: Record<string, string>;
    ip?: string;
    origin?: string;
    site?: string;
  } = {}
) {
  const headers = new Headers({ "cf-connecting-ip": init.ip ?? "203.0.113.1" });

  if (init.form) {
    headers.set("content-type", "application/x-www-form-urlencoded");
    headers.set("origin", init.origin ?? origin);
  }

  if (init.site) headers.set("sec-fetch-site", init.site);

  const response = await worker.fetch(
    new Request(`${origin}${path}`, {
      method: init.form ? "POST" : "GET",
      headers,
      body: init.form ? new URLSearchParams(init.form).toString() : undefined,
    })
  );

  return {
    status: response.status,
    headers: response.headers,
    html: await response.text(),
  };
}

/** Slot starts a page links to. */
const slotsOn = (html: string) =>
  [...html.matchAll(/[?&]amp;start=(\d+)|[?&]start=(\d+)/gu)].map((match) =>
    Number(match[1] ?? match[2])
  );

const guest = (start: number, extra: Record<string, string> = {}) => ({
  start: String(start),
  name: "Grace Guest",
  email: "grace@outside.test",
  notes: "About the proposal",
  timeZone: "Asia/Tokyo",
  ...extra,
});

/** The guest's manage link, from the redirect after booking or moving. */
function manageLink(response: { status: number; headers: Headers }) {
  expect(response.status).toBe(303);
  const location = response.headers.get("location") ?? "";

  expect(location).toMatch(/^\/book\/manage\/[\w-]+\?/u);

  return location.split("?")[0] ?? "";
}

async function hostEvents() {
  const now = Date.now();

  return parsed(
    await call(
      sam.cookie,
      `/api/calendar/events?from=${now - DAY}&to=${now + 10 * DAY}`
    ),
    z.object({
      events: z.array(z.object({ startsAt: z.number(), title: z.string() })),
    })
  ).events;
}

beforeAll(async () => {
  const admin = await bootstrapAdmin();
  sam = await member(admin.cookie, "Sam Lee", "sam@example.test");
});

describe("booking pages", () => {
  it("start with a handle and two starter types that are off", async () => {
    const state = parsed(
      await call(sam.cookie, "/api/calendar/booking?timeZone=Europe/Berlin"),
      z.object({
        handle: z.string(),
        url: z.string(),
        types: z.array(
          z.object({
            slug: z.string(),
            enabled: z.boolean(),
            timeZone: z.string(),
          })
        ),
      })
    );

    ({ handle } = state);
    expect(handle).toBe("sam-lee");
    expect(state.url).toBe(`${origin}/book/sam-lee`);
    expect(
      state.types.map((type) => [type.slug, type.enabled, type.timeZone])
    ).toEqual([
      ["15min", false, "Europe/Berlin"],
      ["30min", false, "Europe/Berlin"],
    ]);

    const page = await visit(`/book/${handle}`);

    expect(page.status).toBe(200);
    expect(page.html).toContain("Book time with Sam Lee");
    expect(page.html).toContain("Nothing can be booked here right now");
    expect((await visit(`/book/${handle}/15min`)).status).toBe(404);
    expect((await visit("/book/nobody-here")).status).toBe(404);
  });

  it("book a free slot once: a second guest for it is refused", async () => {
    const created = await call(sam.cookie, "/api/calendar/booking/types", {
      method: "POST",
      json: {
        slug: "intro",
        name: "Intro call",
        durationMinutes: 30,
        timeZone: "UTC",
        weeklyHours: allWeek,
        enabled: true,
      },
    });

    expect(created.status).toBe(201);
    expect(
      (
        await call(sam.cookie, "/api/calendar/booking/types", {
          method: "POST",
          json: {
            slug: "intro",
            name: "Again",
            durationMinutes: 15,
            timeZone: "UTC",
          },
        })
      ).status
    ).toBe(409);

    const listing = await visit(`/book/${handle}`);

    expect(listing.html).toContain("Intro call");

    // Guests see the type, never the host's calendars.
    const [calendar] = parsed(
      await call(sam.cookie, "/api/calendar/calendars"),
      z.object({ calendars: z.array(z.object({ id: z.string() })) })
    ).calendars;

    expect(listing.html).not.toContain(calendar?.id ?? "?");

    const page = await visit(`/book/${handle}/intro?tz=UTC`);

    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain(
      "default-src 'none'"
    );
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    // The page's own CSS and script come through unescaped.
    expect(page.html).toContain('"Segoe UI"');
    expect(page.html).toContain('searchParams.has("tz")');
    const slots = slotsOn(page.html);

    expect(slots.length).toBeGreaterThan(10);
    const [start = 0] = slots;

    const form = await visit(`/book/${handle}/intro?tz=UTC&start=${start}`);

    expect(form.html).toContain('name="email"');

    const [first, second] = await Promise.all([
      visit(`/book/${handle}/intro`, { form: guest(start) }),
      visit(`/book/${handle}/intro`, {
        form: guest(start, {
          name: "Other Guest",
          email: "other@outside.test",
        }),
      }),
    ]);

    expect([first.status, second.status].toSorted()).toEqual([303, 409]);
    expect(
      (
        await visit(`/book/${handle}/intro`, {
          form: guest(start, { email: "third@outside.test" }),
        })
      ).status
    ).toBe(409);
    expect(
      slotsOn((await visit(`/book/${handle}/intro?tz=UTC`)).html)
    ).not.toContain(start);

    const events = await hostEvents();

    expect(events.map((event) => event.startsAt)).toEqual([start]);
    expect(events[0]?.title).toMatch(/^Intro call: (Grace|Other) Guest$/u);

    const upcoming = parsed(
      await call(sam.cookie, "/api/calendar/booking/bookings"),
      z.object({
        bookings: z.array(
          z.object({
            id: z.string(),
            guestEmail: z.string(),
            startsAt: z.number(),
          })
        ),
      })
    ).bookings;

    expect(upcoming).toHaveLength(1);
    expect(upcoming[0]?.startsAt).toBe(start);

    // The host cancels it; the slot is free again.
    expect(
      (
        await call(
          sam.cookie,
          `/api/calendar/booking/bookings/${upcoming[0]?.id}/cancel`,
          { method: "POST" }
        )
      ).status
    ).toBe(200);
    expect(await hostEvents()).toEqual([]);
    expect(
      slotsOn((await visit(`/book/${handle}/intro?tz=UTC`)).html)
    ).toContain(start);
  });

  it("lets the guest see, move and cancel the booking with their link only", async () => {
    const slots = slotsOn((await visit(`/book/${handle}/intro?tz=UTC`)).html);
    const [start = 0] = slots;
    const booked = await visit(`/book/${handle}/intro`, { form: guest(start) });
    const link = manageLink(booked);

    const manage = await visit(`${link}?tz=Asia/Tokyo`);

    expect(manage.status).toBe(200);
    expect(manage.html).toContain("booked by Grace Guest");
    expect(manage.headers.get("x-robots-tag")).toBe("noindex");
    expect((await visit(`${link.slice(0, -2)}xx`)).status).toBe(404);

    const ics = await visit(`${link}/event.ics`);

    expect(ics.status).toBe(200);
    expect(ics.html).toContain("SUMMARY:Intro call with Sam Lee");
    expect(ics.html).not.toContain("grace@outside.test");

    // Move it a day later; the old link stops working.
    const target = slotsOn(manage.html).find((slot) => slot > start + DAY) ?? 0;

    const moved = await visit(`${link}/reschedule`, {
      form: { start: String(target) },
    });

    const newLink = manageLink(moved);

    expect(newLink).not.toBe(link);
    expect((await visit(link)).status).toBe(404);
    expect((await hostEvents()).map((event) => event.startsAt)).toEqual([
      target,
    ]);

    // Moving onto a taken time is refused.
    await call(sam.cookie, "/api/calendar/events", {
      method: "POST",
      json: {
        title: "Busy",
        startsAt: target + DAY,
        endsAt: target + DAY + 30 * MINUTE,
        timeZone: "UTC",
      },
    });
    expect(
      (
        await visit(`${newLink}/reschedule`, {
          form: { start: String(target + DAY) },
        })
      ).status
    ).toBe(409);

    const cancelled = await visit(`${newLink}/cancel`, { form: {} });

    expect(cancelled.status).toBe(200);
    expect(cancelled.html).toContain("Booking cancelled");
    expect((await visit(`${newLink}/cancel`, { form: {} })).status).toBe(404);
    expect((await hostEvents()).map((event) => event.title)).toEqual(["Busy"]);
  });

  it("never offers time a recurring event takes", async () => {
    const tomorrow = new Date(Date.now() + DAY);
    tomorrow.setUTCHours(10, 0, 0, 0);
    const at = tomorrow.getTime();

    await call(sam.cookie, "/api/calendar/events", {
      method: "POST",
      json: {
        title: "Standup",
        startsAt: at - 7 * DAY,
        endsAt: at - 7 * DAY + 60 * MINUTE,
        timeZone: "UTC",
        rrule: "FREQ=DAILY",
      },
    });

    const slots = slotsOn(
      (
        await visit(
          `/book/${handle}/intro?tz=UTC&from=${tomorrow.toISOString().slice(0, 10)}`
        )
      ).html
    );

    expect(slots).not.toContain(at);
    expect(slots).not.toContain(at + 30 * MINUTE);
    expect(slots).toContain(at + 60 * MINUTE);
    expect(
      (await visit(`/book/${handle}/intro`, { form: guest(at) })).status
    ).toBe(409);
  });

  it("turns away bots, bad input and other sites", async () => {
    const [start = 0] = slotsOn(
      (await visit(`/book/${handle}/intro?tz=UTC`)).html
    );

    const path = `/book/${handle}/intro`;

    const honeypot = await visit(path, {
      form: guest(start, { website: "http://spam.example" }),
      ip: "203.0.113.20",
    });

    expect(honeypot.status).toBe(400);
    expect(
      (
        await visit(path, {
          form: guest(start, { email: "not-an-email" }),
          ip: "203.0.113.20",
        })
      ).status
    ).toBe(400);
    expect(
      (
        await visit(path, {
          form: guest(start, { name: "" }),
          ip: "203.0.113.20",
        })
      ).status
    ).toBe(400);
    expect(
      (
        await visit(path, {
          form: guest(start, { timeZone: "Nowhere/City" }),
          ip: "203.0.113.20",
        })
      ).status
    ).toBe(400);
    expect(
      (
        await visit(path, {
          form: guest(start + 7 * MINUTE),
          ip: "203.0.113.20",
        })
      ).status
    ).toBe(409);
    expect(
      (
        await visit(path, {
          form: guest(start),
          ip: "203.0.113.20",
          origin: "https://evil.test",
        })
      ).status
    ).toBe(404);
    expect(
      (
        await visit(path, {
          form: guest(start),
          ip: "203.0.113.20",
          origin: "",
          site: "cross-site",
        })
      ).status
    ).toBe(404);

    // Markup a guest types comes back escaped.
    const escaped = await visit(path, {
      form: guest(start, { name: "<script>x</script>", email: "bad" }),
      ip: "203.0.113.20",
    });

    expect(escaped.html).not.toContain("<script>x</script>");
    expect(escaped.html).toContain("&lt;script&gt;");
    expect(
      (
        await env.DB.prepare(
          "SELECT count(*) AS total FROM calendar_bookings"
        ).first<{ total: number }>()
      )?.total
    ).toBe(0);
  });

  it("limits booking attempts per address", async () => {
    const statuses: number[] = [];

    for (let index = 0; index < 11; index += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the limit counts requests in order
      const reply = await visit("/book/nobody/x", {
        form: guest(Date.now()),
        ip: "198.51.100.77",
      });

      statuses.push(reply.status);
    }

    expect(statuses.slice(0, 10).every((status) => status === 404)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it("closes when the type is turned off or the host is disabled", async () => {
    const type = parsed(
      await call(sam.cookie, "/api/calendar/booking?timeZone=UTC"),
      z.object({
        types: z.array(z.object({ id: z.string(), slug: z.string() })),
      })
    ).types.find((item) => item.slug === "intro");

    await env.DB.prepare("UPDATE users SET status = 'disabled' WHERE id = ?")
      .bind(sam.id)
      .run();
    expect((await visit(`/book/${handle}`)).status).toBe(404);
    expect((await visit(`/book/${handle}/intro`)).status).toBe(404);
    await env.DB.prepare("UPDATE users SET status = 'active' WHERE id = ?")
      .bind(sam.id)
      .run();

    await call(sam.cookie, `/api/calendar/booking/types/${type?.id}`, {
      method: "PATCH",
      json: { enabled: false },
    });
    expect((await visit(`/book/${handle}/intro`)).status).toBe(404);
  });

  it("forgets bookings 30 days after they end", async () => {
    await call(sam.cookie, "/api/calendar/booking/types", {
      method: "POST",
      json: {
        slug: "chat",
        name: "Chat",
        durationMinutes: 30,
        timeZone: "UTC",
        weeklyHours: allWeek,
        enabled: true,
      },
    });

    const [start = 0] = slotsOn(
      (await visit(`/book/${handle}/chat?tz=UTC`)).html
    );

    manageLink(
      await visit(`/book/${handle}/chat`, {
        form: guest(start),
        ip: "203.0.113.30",
      })
    );

    const count = async () =>
      (
        await env.DB.prepare(
          "SELECT count(*) AS total FROM calendar_bookings"
        ).first<{ total: number }>()
      )?.total;

    expect(await count()).toBe(1);
    await hooks.scheduled();
    expect(await count()).toBe(1);
    await env.DB.prepare("UPDATE calendar_bookings SET ends_at = ?")
      .bind(Date.now() - 31 * DAY)
      .run();
    await hooks.scheduled();
    expect(await count()).toBe(0);
    // The host keeps the event.
    expect(
      (await hostEvents()).some((event) => event.title === "Chat: Grace Guest")
    ).toBe(true);
  });
});
