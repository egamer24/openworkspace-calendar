# Calendar for OpenWorkspace

A community module for [OpenWorkspace](https://github.com/iivankin/openworkspace).
It adds a **Calendar** app at `/calendar`, next to Mail in the app switcher:

- several calendars per person, with colors and show/hide;
- events with RFC 5545 recurrence (daily, weekly, monthly, yearly, with
  intervals, weekdays, ordinals such as "last Friday", month days, months,
  COUNT and UNTIL), exceptions, and edits of one occurrence, this and the
  following ones, or the whole series;
- recurring events keep their wall-clock time across daylight saving changes;
- month, week and agenda views;
- `.ics` import and export, and a secret **feed URL** per calendar that phone
  and desktop calendar apps can subscribe to (reminders travel with it);
- free/busy;
- public **booking pages** (`/book/<handle>`) where people outside the
  workspace pick a free time, with weekly hours, date overrides, buffers,
  minimum notice, a horizon and a daily cap, and a private link to move or
  cancel their booking;
- API routes and MCP tools with read and write OAuth scopes;
- **Administration → Calendars** to change booking page addresses and delete a
  person's calendar data.

## Compatibility

**Requires `@open-workspace/core` 0.4.2 or later.** The test suites pass
against 0.4.2 from npm and against core's `master` at
iivankin/openworkspace@8d61918. `package.json` declares the peer dependency
`"@open-workspace/core": ">=0.4.2"`.

The calendar doesn't need the mail module. With it, Mail and Calendar share
the app switcher.

## Install

In your deployment project:

```sh
bun add openworkspace-calendar
```

List the module in `alchemy.run.ts`:

```ts
import { Email } from "@open-workspace/email/alchemy";
import { Calendar } from "openworkspace-calendar";

OpenWorkspace({
  hostname: "mail.acme.com",
  mailDomains: ["acme.com"],
  modules: [Email(), Calendar()],
});
```

Then run `bun run deploy`. The package already contains its migration
(`migrations/0000_calendar.sql`), and core applies it on deploy as
`modules/calendar/…`. `Calendar()` also tells core to run the Worker for
`/book` before static assets, since the booking pages are served by the
Worker.

## How it works

- **Storage.** Everything is in the workspace's D1 database, in tables
  prefixed `calendar_`. The module API documents D1 tables for modules, and a
  D1 batch is enough for the one place that needs a transaction (booking, see
  below). The old pre-module version used a Durable Object per person.
- **Times.** Instants are UTC epoch milliseconds. A timed event keeps its IANA
  time zone; recurrence is expanded on the server in that zone with
  [`rrule-temporal`](https://www.npmjs.com/package/rrule-temporal), which
  bundles a Temporal polyfill because Workers have no `Temporal`. All-day
  events are UTC midnights with an exclusive end, and recur in UTC so their
  dates never move. A wall-clock time that a DST jump skips resolves to the
  later offset; a repeated one to the first, as RFC 5545 says.
- **Feeds.** "Make a feed URL" creates a random token. Only its SHA-256 is
  stored, so the URL is shown once; making a new one replaces the old URL.
  `/api/calendar-feeds/<token>.ics` needs no sign-in and works only while its
  owner is active. Recurring series are written with `TZID` and a generated
  `VTIMEZONE`, other times in UTC; lines are folded at 75 octets without
  splitting UTF-8 characters.
- **Import.** `.ics` files are parsed in one linear pass per line (a regex
  split was quadratic in the number of `;`, so one crafted line could burn the
  Worker's CPU). Events outside the supported subset, such as `RDATE`,
  `BYSETPOS` or an unknown time zone, are skipped and listed in the report.
  Common Windows time zone names are mapped to IANA ones. An event whose UID
  the person already has is skipped, so importing a file twice is harmless.
- **Booking pages.** Each person gets a handle from their name the first time
  they open **Booking pages**, plus two starter types (15 and 30 minutes),
  both off. A type has weekly hours in a time zone, date overrides and
  blackout days, buffers, minimum notice, how many days ahead, the start-time
  interval and an optional daily cap. Free slots are the hours minus busy
  time on **all** the host's calendars (recurring events expanded; free and
  cancelled events ignored), padded by the buffers. Each local date is
  converted on its own, so slots keep their wall-clock time across DST.
- **No double booking.** Booking checks the slot, then inserts the event and
  the booking in one D1 batch whose first statement checks again in SQL that
  no busy event overlaps and the day's cap isn't reached. Two guests racing
  for one slot get one booking and one "no longer available" (409). Moving a
  booking works the same way.
- **The public pages** are plain server-rendered HTML forms with a strict
  Content-Security-Policy (no third-party anything), `Referrer-Policy:
  no-referrer` and `noindex`. A tiny inline script only adds the guest's time
  zone to the URL; without script the page shows UTC and a zone picker.
  Guests only ever see free start times, the type's name, description,
  duration and location, and the host's name.

## What the module can't do (yet)

These were in the original, pre-module calendar and are left out because the
module API has no supported way to do them:

- **No email.** Core gives modules no way to send mail, and incoming mail goes
  to the mail module only. So there are no invitations or RSVPs (iTIP
  `REQUEST`/`REPLY`/`CANCEL`), no guest confirmation or cancellation emails,
  and no inbound `.ics` parsing (iivankin/openworkspace#19). Guests are
  recorded on events and exported in `.ics`, but nobody is emailed. Instead:
  - after booking, the guest lands on their booking's page, whose address is
    their private link to move or cancel it, with an "Add to your calendar
    (.ics)" download;
  - the module sends the webhook events **`booking.created`** (also on a
    move) and **`booking.cancelled`**, so an automation can email the guest or
    notify the host.
- **No push reminders.** Modules can't send push notifications. Reminders are
  exported as `VALARM`s, so a calendar app subscribed to the feed reminds you.
- **No Turnstile.** The original could put Cloudflare Turnstile on booking
  forms. The pages here use a honeypot field, per-address rate limits, input
  validation and the daily cap; Turnstile can be added as an optional secret
  later.
- **No on/off switch.** Installing the module is the switch.

## Data and privacy

The module stores personal data. Operators should list it in their records of
processing.

| What                 | Whose               | Where                                                                               |
| -------------------- | ------------------- | ----------------------------------------------------------------------------------- |
| Calendars and events | the member          | titles, descriptions, locations, times, reminders                                   |
| Event guests         | people they name    | email address, name, role and answer, as typed or imported                          |
| Event organizers     | from imported files | email address and name                                                              |
| Booking page address | the member          | a handle made from their name, e.g. `/book/sam-lee`                                 |
| Bookings             | outside guests      | name, email, time zone, notes, time                                                 |
| Booking events       | outside guests      | the event's title has the guest's name; its description their name, email and notes |

**Booking pages are public.** Anyone with a person's link sees their name, the
booking types they turned on, and when they are free (not what they are doing).
Turn a type off, or all of them, to close the page. Feed URLs are bearer
links: anyone who has one can read that calendar until the owner makes a new
one or turns it off.

**Retention.** Booking rows (the guest's name, email, time zone and notes)
are deleted 30 days after the meeting ends, by core's hourly cron. The
calendar event a booking made stays in the host's calendar like any other
event, with the guest's name, email and notes in it, until the host deletes
it. Everything else stays until it is deleted.

**Deletion.**

| When this happens…                                         | …this is deleted                                                         |
| ---------------------------------------------------------- | ------------------------------------------------------------------------ |
| A member deletes an event or a calendar                    | the events, and bookings made into them                                  |
| A host or guest cancels a booking                          | the booking and its event                                                |
| A member deletes a booking type                            | the type and its bookings (their events stay)                            |
| An administrator uses **Delete calendar data** for someone | all their calendars, events, booking types, bookings and handle          |
| A person's user row is deleted                             | everything above, through the tables' foreign keys (`ON DELETE CASCADE`) |
| A person is disabled                                       | nothing, but their booking page, booking links and feeds stop working    |

Core has no "delete person" action today (people are disabled), so for an
erasure request use **Administration → Calendars → Delete calendar data**. A
guest who asks to be forgotten: the host cancels the booking, which deletes it
and its event.

The `booking.*` webhooks carry the guest's name, email and notes to whatever
endpoint an administrator configured. The module doesn't take part in core's
backups yet: a restore brings back core's data, not calendars.

## Permissions and scopes

| Permission         | Allows                                                                                  |
| ------------------ | --------------------------------------------------------------------------------------- |
| `manage_calendars` | Administration → Calendars: change anyone's booking page address, delete someone's data |

Administrators always have it. OAuth scopes, for apps and MCP clients:

| Scope             | Allows                                                            | Default |
| ----------------- | ----------------------------------------------------------------- | ------- |
| `calendar.read`   | Calendars, events, free/busy, booking types and upcoming bookings | yes     |
| `calendar.write`  | Creating, changing and deleting them, and cancelling bookings     | no      |
| `admin.calendars` | The administration routes, for people with `manage_calendars`     | no      |

## API

All routes are under `/api/calendar` and need a signed-in person: a browser
session or an OAuth token with the scope shown. Instants are epoch
milliseconds or ISO 8601 with an offset.

| Method and path                            | Scope   | Does                                                                                     |
| ------------------------------------------ | ------- | ---------------------------------------------------------------------------------------- |
| `GET /calendars`                           | `read`  | Your calendars (a first call makes "Personal")                                           |
| `POST /calendars`                          | `write` | `{ name, color }`; at most 50                                                            |
| `PATCH /calendars/:id`                     | `write` | `{ name?, color?, visible? }`                                                            |
| `DELETE /calendars/:id`                    | `write` | Deletes it and its events                                                                |
| `POST /calendars/:id/feed`                 | `write` | Makes a new feed URL, `{ feedUrl }`, shown once                                          |
| `DELETE /calendars/:id/feed`               | `write` | Turns the feed URL off                                                                   |
| `POST /calendars/:id/import`               | `write` | `{ ics, timeZone? }` → `{ imported, skipped }`                                           |
| `GET /calendars/:id/export`                | `read`  | The calendar as `.ics`                                                                   |
| `GET /events?from&to&calendarId?`          | `read`  | Occurrences in a range of at most 400 days, recurrences expanded                         |
| `POST /events`                             | `write` | Creates an event                                                                         |
| `GET /events/:id`                          | `read`  | The stored row                                                                           |
| `PATCH /events/:id`                        | `write` | Changes it; for a series `scope` is `this`, `following` or `all`, with `occurrenceStart` |
| `DELETE /events/:id?scope&occurrenceStart` | `write` | Deletes it, an occurrence, or this and following                                         |
| `GET /freebusy?from&to`                    | `read`  | Merged busy intervals across your calendars                                              |
| `GET /booking?timeZone`                    | `read`  | Your handle, booking page URL and booking types                                          |
| `POST /booking/types`                      | `write` | Creates a booking type                                                                   |
| `PATCH /booking/types/:id`                 | `write` | Changes it                                                                               |
| `DELETE /booking/types/:id`                | `write` | Deletes it                                                                               |
| `GET /booking/bookings`                    | `read`  | Upcoming bookings, with guests' names, emails and notes                                  |
| `POST /booking/bookings/:id/cancel`        | `write` | Cancels one; sends `booking.cancelled`                                                   |

Administration, for `manage_calendars`: `GET /api/admin/calendars`,
`PUT /api/admin/calendars/:userId/handle` (`{ handle }`) and
`DELETE /api/admin/calendars/:userId`.

Public, without sign-in: `GET /api/calendar-feeds/<token>.ics`, and the booking
pages under `/book` (`/book/<handle>`, `/book/<handle>/<type>`, and the guest's
`/book/manage/<token>`).

MCP tools: `list_calendars`, `list_calendar_events`, `get_free_busy`,
`list_booking_types`, `list_upcoming_bookings` (read), and
`create_calendar_event`, `update_calendar_event`, `delete_calendar_event`,
`cancel_booking` (write).

## Developing

The dev dependencies on `@open-workspace/core` and `@open-workspace/email`
point at tarballs in `.core/` (gitignored), packed from a checkout of
iivankin/openworkspace, so the module is developed against core's `master`:

```sh
bun scripts/pack-core.ts ../openworkspace   # an installed checkout
bun install
```

To work against the npm release instead, set both dev dependencies to
`0.4.2` (or later) and delete `scripts/pack-core.ts`.

```sh
bun run typecheck
bun run lint && bun run format:check   # upstream's oxlint/oxfmt config
bun run test:unit                      # recurrence, DST, ICS, slots
bun run test:stack                     # core + this module on Alchemy's local runtime
bun run dev                            # http://localhost:5191, "Open seeded local demo"
```

The demo seeds two events and turns on one booking type, so `/calendar` and
the booking page have something to show. `bun run db:generate` writes the next
migration after a change to `worker/schema.ts`; never edit a released one.

## License

Apache-2.0, like OpenWorkspace. `tools/oxlint/anti-slop` is vendored from
upstream under its MIT license.
