import { createDb, withinRateLimit } from "@open-workspace/core/module";
import type { AppEnv, Database } from "@open-workspace/core/module";
import { Hono } from "hono";
import type { Context } from "hono";
import { html, raw } from "hono/html";

import {
  formatSlotDateTime,
  formatSlotTime,
  groupSlotsByDay,
} from "../shared/booking";
import { isValidTimeZone, localDateKey, zonedToUtc } from "../shared/calendar";
import { BOOKING_PATH } from "../shared/module";
import {
  announceBooking,
  book,
  bookingByToken,
  cancelBooking,
  enabledType,
  enabledTypes,
  hostByHandle,
  publicBookingType,
  reschedule,
  slotsFor,
} from "./booking";
import { getEvent } from "./events";
import { serializeCalendar } from "./ics";
import type { BookingRecord, BookingTypeRecord } from "./schema";
import { guestFormSchema } from "./schemas";

/**
 * The public booking pages under /book, for anyone with the link: no
 * sign-in, plain HTML forms, and nothing about the host's calendar but the
 * free start times. A guest's cancel/reschedule link
 * (`/book/manage/<token>`) is the only credential for their booking.
 */

const WEEK_DAYS = 7;

type PublicContext = Context<AppEnv>;

type Html = ReturnType<typeof html>;

/** The page's address as Cloudflare saw it; IPv6 by its /64, which one subscriber holds. */
function clientKey(c: PublicContext) {
  const ip = c.req.header("cf-connecting-ip") ?? "unknown";

  if (!ip.includes(":")) return ip;
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];

  const groups = [
    ...left,
    ...Array.from(
      { length: Math.max(0, 8 - left.length - right.length) },
      () => "0"
    ),
    ...right,
  ];

  return `${groups.slice(0, 4).join(":")}::/64`;
}

const limits = {
  read: { binding: "RATE_LIMIT_120", action: "booking-read" },
  submit: { binding: "RATE_LIMIT_10", action: "booking-submit" },
  manage: { binding: "RATE_LIMIT_20", action: "booking-manage" },
} as const;

async function overLimit(c: PublicContext, kind: keyof typeof limits) {
  const { binding, action } = limits[kind];

  return !(await withinRateLimit(c, binding, action, clientKey(c)));
}

function page(
  c: PublicContext,
  input: {
    title: string;
    body: Html;
    status?: 200 | 400 | 403 | 404 | 409 | 429;
  }
) {
  const nonce = crypto.randomUUID().replaceAll("-", "");

  c.header(
    "content-security-policy",
    `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`
  );
  // Manage links carry their token in the path: never hand it to another
  // site. ("no-referrer" would make browsers send `Origin: null` on the
  // page's own form posts.)
  c.header("referrer-policy", "same-origin");
  c.header("x-content-type-options", "nosniff");
  c.header("cache-control", "no-store");
  c.header("x-robots-tag", "noindex");

  if (input.status === 429) c.header("retry-after", "60");

  return c.html(
    html`<!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <title>${input.title}</title>
          <style nonce="${nonce}">
            ${raw(styles)}
          </style>
          <script nonce="${nonce}">
            ${raw(timeZoneScript)};
          </script>
        </head>
        <body>
          <main>${input.body}</main>
        </body>
      </html>`,
    input.status ?? 200
  );
}

const styles = `
:root { color-scheme: light dark; --bg: #f7f7f8; --surface: #fff; --text: #18181b; --muted: #63636e; --border: #e4e4e7; --primary: #2563eb; --primary-text: #fff; --danger: #b91c1c; }
@media (prefers-color-scheme: dark) { :root { --bg: #111113; --surface: #1b1b1f; --text: #f4f4f5; --muted: #a1a1aa; --border: #2e2e33; --primary: #60a5fa; --primary-text: #0b1220; --danger: #f87171; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 46rem; margin: 0 auto; padding: 2rem 1rem 4rem; }
h1 { font-size: 1.5rem; margin: 0 0 .25rem; letter-spacing: -.01em; }
h2 { font-size: 1rem; margin: 1.5rem 0 .5rem; }
p { margin: .25rem 0; }
.muted { color: var(--muted); }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 1rem 1.25rem; margin: 1rem 0; }
.types { list-style: none; padding: 0; margin: 0; }
.types a { display: block; padding: .9rem 1.1rem; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); color: inherit; text-decoration: none; margin-bottom: .5rem; }
.types a:hover, .types a:focus-visible { border-color: var(--primary); }
.days { display: grid; gap: .75rem; grid-template-columns: repeat(auto-fill, minmax(9.5rem, 1fr)); }
.day h3 { font-size: .85rem; margin: 0 0 .4rem; }
.slot { display: block; text-align: center; padding: .4rem; margin-bottom: .35rem; border: 1px solid var(--border); border-radius: 8px; color: var(--primary); text-decoration: none; font-variant-numeric: tabular-nums; background: var(--surface); }
.slot:hover, .slot:focus-visible { border-color: var(--primary); }
nav.week { display: flex; justify-content: space-between; align-items: center; gap: .5rem; margin: 1rem 0 .5rem; }
nav.week a { color: var(--primary); }
label { display: block; font-weight: 600; font-size: .9rem; margin: .9rem 0 .3rem; }
input, textarea, select { width: 100%; font: inherit; color: inherit; background: var(--bg); border: 1px solid var(--border); border-radius: 8px; padding: .55rem .7rem; }
textarea { min-height: 6rem; }
button { font: inherit; font-weight: 600; border: 0; border-radius: 8px; padding: .6rem 1.1rem; background: var(--primary); color: var(--primary-text); cursor: pointer; margin-top: 1rem; }
button.secondary { background: transparent; color: var(--danger); border: 1px solid var(--border); }
.error { color: var(--danger); font-weight: 600; }
.honeypot { position: absolute; left: -10000px; width: 1px; height: 1px; overflow: hidden; }
form.zone { display: flex; gap: .5rem; align-items: end; }
form.zone label { margin: 0; }
form.zone button { margin: 0; white-space: nowrap; }
.grow { flex: 1; }
.note { margin-top: 1rem; }
`;

/**
 * Without `?tz`, the page reloads once in the guest's own zone. Without
 * script it stays in UTC, and the zone form changes it.
 */
const timeZoneScript = `
(function () {
  var url = new URL(location.href);
  if (url.searchParams.has("tz")) return;
  try { url.searchParams.set("tz", Intl.DateTimeFormat().resolvedOptions().timeZone); location.replace(url); } catch (e) {}
})();
`;

function guestZone(c: PublicContext, fallback = "UTC") {
  const tz = c.req.query("tz") ?? "";

  return tz.length <= 100 && isValidTimeZone(tz) ? tz : fallback;
}

function zoneForm(timeZone: string, keep: Record<string, string>) {
  const zones = Intl.supportedValuesOf("timeZone");

  return html`<form class="zone" method="get">
    ${Object.entries(keep).map(
      ([name, value]) =>
        html`<input type="hidden" name="${name}" value="${value}" />`
    )}
    <div class="grow">
      <label for="tz">Time zone</label>
      <select id="tz" name="tz">
        ${(zones.includes(timeZone) ? zones : [timeZone, ...zones]).map(
          (zone) =>
            html`<option value="${zone}" ${zone === timeZone ? "selected" : ""}>
              ${zone}
            </option>`
        )}
      </select>
    </div>
    <button type="submit">Show times</button>
  </form>`;
}

function notFoundPage(
  c: PublicContext,
  message = "This booking page doesn't exist."
) {
  return page(c, {
    title: "Not found",
    status: 404,
    body: html`<h1>Not found</h1>
      <p class="muted">${message}</p>`,
  });
}

function limitedPage(c: PublicContext) {
  return page(c, {
    title: "Too many requests",
    status: 429,
    body: html`<h1>Too many requests</h1>
      <p class="muted">Please wait a minute and try again.</p>`,
  });
}

/** The week shown: 7 days from `?from` (a date in the guest's zone), not before today. */
function week(c: PublicContext, timeZone: string) {
  const today = localDateKey(Date.now(), timeZone);

  const asked = /^\d{4}-\d{2}-\d{2}$/u.test(c.req.query("from") ?? "")
    ? (c.req.query("from") ?? today)
    : today;

  const first = asked < today ? today : asked;
  const [year = 0, month = 1, day = 1] = first.split("-").map(Number);

  const midnight = (offset: number) =>
    zonedToUtc(
      { year, month, day: day + offset, hour: 0, minute: 0, second: 0 },
      timeZone
    );

  const date = (offset: number) => {
    const at = new Date(Date.UTC(year, month - 1, day + offset));

    return at.toISOString().slice(0, 10);
  };

  return {
    from: midnight(0),
    to: midnight(WEEK_DAYS),
    previous: first > today ? date(-WEEK_DAYS) : null,
    next: date(WEEK_DAYS),
  };
}

function slotGrid(input: {
  slots: number[];
  timeZone: string;
  link: (slot: number) => string;
  weekLink: (from: string) => string;
  range: ReturnType<typeof week>;
}) {
  const days = groupSlotsByDay(input.slots, input.timeZone);

  const dayLabel = new Intl.DateTimeFormat("en-US", {
    timeZone: input.timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
  });

  return html`<nav class="week">
      ${
        input.range.previous
          ? html`<a href="${input.weekLink(input.range.previous)}"
              >← Earlier</a
            >`
          : html`<span></span>`
      }
      <span class="muted">Times in ${input.timeZone}</span>
      <a href="${input.weekLink(input.range.next)}">Later →</a>
    </nav>
    ${
      days.length
        ? html`<div class="days">
            ${days.map(
              (day) =>
                html`<section class="day">
                  <h3>${dayLabel.format(day.slots[0])}</h3>
                  ${day.slots.map(
                    (slot) =>
                      html`<a class="slot" href="${input.link(slot)}"
                        >${formatSlotTime(slot, input.timeZone, "en-US")}</a
                      >`
                  )}
                </section>`
            )}
          </div>`
        : html`<p class="card muted">No free times this week.</p>`
    }`;
}

function query(values: Record<string, string>) {
  return `?${new URLSearchParams(values).toString()}`;
}

/** A form post from another site is refused, by what the browser says about it. */
function crossSite(c: PublicContext) {
  const origin = c.req.header("origin");

  return (
    c.req.header("sec-fetch-site") === "cross-site" ||
    (Boolean(origin) && origin !== new URL(c.req.url).origin)
  );
}

async function formFields(c: PublicContext) {
  const body = await c.req.parseBody();

  return Object.fromEntries(
    Object.entries(body).flatMap(([key, value]) =>
      value instanceof File || Array.isArray(value) ? [] : [[key, value]]
    )
  );
}

function typeHeader(hostName: string, type: BookingTypeRecord) {
  const view = publicBookingType(type);

  return html`<p class="muted">${hostName}</p>
    <h1>${view.name}</h1>
    <p class="muted">
      ${view.durationMinutes}
      minutes${view.location ? html` · ${view.location}` : ""}
    </p>
    ${view.description ? html`<p>${view.description}</p>` : ""}`;
}

function bookingForm(input: {
  hostName: string;
  type: BookingTypeRecord;
  start: number;
  timeZone: string;
  error?: string;
  values?: Record<string, string>;
}) {
  const values = input.values ?? {};

  return html`<div class="card">
    <h2>${formatSlotDateTime(input.start, input.timeZone, "en-US")}</h2>
    <p class="muted">${input.timeZone}</p>
    ${input.error ? html`<p class="error" role="alert">${input.error}</p>` : ""}
    <form method="post">
      <input type="hidden" name="start" value="${String(input.start)}" />
      <input type="hidden" name="timeZone" value="${input.timeZone}" />
      <label for="name">Your name</label>
      <input
        id="name"
        name="name"
        required
        maxlength="120"
        autocomplete="name"
        value="${values.name ?? ""}"
      />
      <label for="email">Email</label>
      <input
        id="email"
        name="email"
        type="email"
        required
        maxlength="320"
        autocomplete="email"
        value="${values.email ?? ""}"
      />
      ${
        input.type.collectNotes
          ? html`<label for="notes"
                >Anything to share before the meeting? (optional)</label
              >
              <textarea id="notes" name="notes" maxlength="2000">
${values.notes ?? ""}</textarea>`
          : ""
      }
      <div class="honeypot" aria-hidden="true">
        <label for="website">Leave this empty</label>
        <input id="website" name="website" tabindex="-1" autocomplete="off" />
      </div>
      <button type="submit">Book</button>
    </form>
    <p class="muted note">
      ${input.hostName} gets your name, email and notes with the booking, in
      their calendar.
    </p>
  </div>`;
}

async function hostAndType(db: Database, handle: string, slug: string) {
  const host = await hostByHandle(db, handle);
  const type = host ? await enabledType(db, host.id, slug) : undefined;

  return host && type ? { host, type } : undefined;
}

function manageView(
  c: PublicContext,
  input: {
    token: string;
    booking: BookingRecord;
    type: BookingTypeRecord;
    hostName: string;
    slots: number[];
    range: ReturnType<typeof week>;
    timeZone: string;
    notice?: string;
  }
) {
  const { booking, type, timeZone, token } = input;
  const base = `${BOOKING_PATH}/manage/${encodeURIComponent(token)}`;
  const start = Number(c.req.query("start") ?? Number.NaN);
  // Its own time isn't another time to move to.
  const slots = input.slots.filter((slot) => slot !== booking.startsAt);
  const picking = slots.includes(start);

  return page(c, {
    title: `${type.name} with ${input.hostName}`,
    body: html`${input.notice ? html`<p class="card">${input.notice}</p>` : ""}
      ${typeHeader(input.hostName, type)}
      <div class="card">
        <h2>${formatSlotDateTime(booking.startsAt, timeZone, "en-US")}</h2>
        <p class="muted">${timeZone} · booked by ${booking.guestName}</p>
        <p class="muted">
          Keep this page's address: it is how you cancel or move the booking.
          <a href="${base}/event.ics">Add to your calendar (.ics)</a>
        </p>
        <form method="post" action="${base}/cancel">
          <button class="secondary" type="submit">Cancel the booking</button>
        </form>
      </div>
      ${
        picking
          ? html`<div class="card">
              <h2>Move to ${formatSlotDateTime(start, timeZone, "en-US")}?</h2>
              <form method="post" action="${base}/reschedule">
                <input type="hidden" name="start" value="${String(start)}" />
                <input type="hidden" name="tz" value="${timeZone}" />
                <button type="submit">Move the booking</button>
              </form>
              <p>
                <a href="${base}${query({ tz: timeZone })}">← Other times</a>
              </p>
            </div>`
          : html`<h2>Move to another time</h2>
              ${slotGrid({
                slots,
                timeZone,
                range: input.range,
                link: (slot) =>
                  `${base}${query({ tz: timeZone, start: String(slot) })}`,
                weekLink: (from) => `${base}${query({ tz: timeZone, from })}`,
              })}`
      }
      ${zoneForm(timeZone, {})}`,
  });
}

export const publicBookingRoutes = new Hono<AppEnv>()
  .get(`${BOOKING_PATH}/manage/:token/event.ics`, async (c) => {
    if (await overLimit(c, "read")) return limitedPage(c);
    const db = createDb(c.env.DB);
    const found = await bookingByToken(db, c.req.param("token"));

    const event = found
      ? await getEvent(db, found.booking.userId, found.booking.eventId)
      : undefined;

    if (!found || !event) {
      return notFoundPage(c, "This link is invalid or has expired.");
    }

    const title = `${found.type.name} with ${found.hostName}`;

    return c.body(
      serializeCalendar({
        events: [
          { ...event, title, description: "", reminders: [], attendees: [] },
        ],
      }),
      200,
      {
        "content-type": "text/calendar; charset=utf-8",
        "content-disposition": 'attachment; filename="booking.ics"',
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      }
    );
  })
  .get(`${BOOKING_PATH}/manage/:token`, async (c) => {
    if (await overLimit(c, "read")) return limitedPage(c);
    const db = createDb(c.env.DB);
    const token = c.req.param("token");
    const found = await bookingByToken(db, token);

    if (!found) return notFoundPage(c, "This link is invalid or has expired.");
    const timeZone = guestZone(c, found.booking.guestTimeZone);
    const range = week(c, timeZone);

    const slots = found.type.enabled
      ? await slotsFor(db, found.type, range, found.booking)
      : [];

    const done = c.req.query("done");

    const notices = {
      booked: "You're booked. A confirmation is on this page.",
      moved: "The booking was moved.",
    };

    return manageView(c, {
      token,
      ...found,
      slots,
      range,
      timeZone,
      notice: done === "booked" || done === "moved" ? notices[done] : undefined,
    });
  })
  .post(`${BOOKING_PATH}/manage/:token/cancel`, async (c) => {
    if (crossSite(c)) return notFoundPage(c);

    if (await overLimit(c, "manage")) return limitedPage(c);
    const db = createDb(c.env.DB);
    const found = await bookingByToken(db, c.req.param("token"));

    if (!found || !(await cancelBooking(db, found.booking))) {
      return notFoundPage(c, "This link is invalid or has expired.");
    }

    announceBooking(
      { env: c.env, defer: (task) => c.executionCtx.waitUntil(task) },
      "cancelled",
      { booking: found.booking, type: found.type, by: "guest" }
    );

    return page(c, {
      title: "Booking cancelled",
      body: html`<h1>Booking cancelled</h1>
        <p class="muted">
          ${found.type.name} with ${found.hostName} on
          ${formatSlotDateTime(found.booking.startsAt, found.booking.guestTimeZone, "en-US")}
          is cancelled.
        </p>`,
    });
  })
  .post(`${BOOKING_PATH}/manage/:token/reschedule`, async (c) => {
    if (crossSite(c)) return notFoundPage(c);

    if (await overLimit(c, "manage")) return limitedPage(c);
    const db = createDb(c.env.DB);
    const fields = await formFields(c);
    const start = Number(fields.start);
    const found = await bookingByToken(db, c.req.param("token"));

    if (!found || !found.type.enabled) {
      return notFoundPage(c, "This link is invalid or has expired.");
    }

    const moved = Number.isSafeInteger(start)
      ? await reschedule(c.env, db, found, start)
      : null;

    if (!moved?.ok) {
      return page(c, {
        title: "That time is taken",
        status: 409,
        body: html`<h1>That time is no longer available</h1>
          <p>
            <a
              href="${BOOKING_PATH}/manage/${encodeURIComponent(c.req.param("token"))}"
              >Pick another time</a
            >
          </p>`,
      });
    }

    announceBooking(
      { env: c.env, defer: (task) => c.executionCtx.waitUntil(task) },
      "created",
      { booking: moved.value.booking, type: found.type, by: "guest" }
    );

    const tz =
      fields.tz && isValidTimeZone(fields.tz)
        ? fields.tz
        : found.booking.guestTimeZone;

    return c.redirect(
      `${BOOKING_PATH}/manage/${encodeURIComponent(moved.value.token)}${query({ tz, done: "moved" })}`,
      303
    );
  })
  .get(`${BOOKING_PATH}/:handle`, async (c) => {
    if (await overLimit(c, "read")) return limitedPage(c);
    const db = createDb(c.env.DB);
    const host = await hostByHandle(db, c.req.param("handle"));

    if (!host) return notFoundPage(c);
    const types = await enabledTypes(db, host.id);
    const handle = encodeURIComponent(c.req.param("handle"));

    return page(c, {
      title: `Book time with ${host.name}`,
      body: html`<h1>Book time with ${host.name}</h1>
        ${
          types.length
            ? html`<ul class="types">
                ${types.map(
                  (type) =>
                    html`<li>
                      <a
                        href="${BOOKING_PATH}/${handle}/${encodeURIComponent(type.slug)}"
                      >
                        <strong>${type.name}</strong>
                        <span class="muted">
                          · ${type.durationMinutes} minutes</span
                        >
                        ${type.description ? html`<br /><span class="muted">${type.description}</span>` : ""}
                      </a>
                    </li>`
                )}
              </ul>`
            : html`<p class="card muted">
                Nothing can be booked here right now.
              </p>`
        }`,
    });
  })
  .get(`${BOOKING_PATH}/:handle/:slug`, async (c) => {
    if (await overLimit(c, "read")) return limitedPage(c);
    const db = createDb(c.env.DB);

    const found = await hostAndType(
      db,
      c.req.param("handle"),
      c.req.param("slug")
    );

    if (!found) return notFoundPage(c);
    const { host, type } = found;
    const timeZone = guestZone(c);
    const start = Number(c.req.query("start") ?? Number.NaN);
    const base = `${BOOKING_PATH}/${encodeURIComponent(c.req.param("handle"))}/${encodeURIComponent(type.slug)}`;

    if (Number.isSafeInteger(start)) {
      const free = await slotsFor(db, type, { from: start, to: start + 1 });

      return page(c, {
        title: `${type.name} with ${host.name}`,
        body: html`${typeHeader(host.name, type)}
          ${
            free.includes(start)
              ? bookingForm({ hostName: host.name, type, start, timeZone })
              : html`<p class="card error">
                  That time is no longer available.
                </p>`
          }
          <p><a href="${base}${query({ tz: timeZone })}">← Other times</a></p>`,
      });
    }

    const range = week(c, timeZone);
    const slots = await slotsFor(db, type, range);

    return page(c, {
      title: `${type.name} with ${host.name}`,
      body: html`${typeHeader(host.name, type)}
      ${slotGrid({
        slots,
        timeZone,
        range,
        link: (slot) =>
          `${base}${query({ tz: timeZone, start: String(slot) })}`,
        weekLink: (from) => `${base}${query({ tz: timeZone, from })}`,
      })}
      ${zoneForm(timeZone, {})}`,
    });
  })
  .post(`${BOOKING_PATH}/:handle/:slug`, async (c) => {
    if (crossSite(c)) return notFoundPage(c);

    if (await overLimit(c, "submit")) return limitedPage(c);
    const db = createDb(c.env.DB);

    const found = await hostAndType(
      db,
      c.req.param("handle"),
      c.req.param("slug")
    );

    if (!found) return notFoundPage(c);
    const { host, type } = found;
    const fields = await formFields(c);
    const parsed = guestFormSchema.safeParse(fields);

    const timeZone =
      fields.timeZone && isValidTimeZone(fields.timeZone)
        ? fields.timeZone
        : "UTC";

    const start = Number(fields.start);

    const again = (status: 400 | 409, error: string) =>
      page(c, {
        title: `${type.name} with ${host.name}`,
        status,
        body: html`${typeHeader(host.name, type)}
        ${
          Number.isSafeInteger(start)
            ? bookingForm({
                hostName: host.name,
                type,
                start,
                timeZone,
                error,
                values: fields,
              })
            : html`<p class="error">${error}</p>`
        }`,
      });

    if (!parsed.success) {
      return again(400, parsed.error.issues[0]?.message ?? "Check the form");
    }

    // A bot filled in the field people never see.
    if (parsed.data.website) {
      return again(400, "The booking could not be completed");
    }

    const booked = await book(c.env, db, type, {
      ...parsed.data,
      notes: type.collectNotes ? parsed.data.notes : "",
    });

    if (!booked.ok) {
      return page(c, {
        title: "That time is taken",
        status: 409,
        body: html`${typeHeader(host.name, type)}
          <p class="card error">${booked.message}.</p>
          <p>
            <a
              href="${BOOKING_PATH}/${encodeURIComponent(c.req.param("handle"))}/${encodeURIComponent(type.slug)}${query({ tz: timeZone })}"
              >Pick another time</a
            >
          </p>`,
      });
    }

    announceBooking(
      { env: c.env, defer: (task) => c.executionCtx.waitUntil(task) },
      "created",
      { booking: booked.value.booking, type, by: "guest" }
    );

    return c.redirect(
      `${BOOKING_PATH}/manage/${encodeURIComponent(booked.value.token)}${query({ tz: timeZone, done: "booked" })}`,
      303
    );
  });
