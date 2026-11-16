import { avatarSrc } from "@open-workspace/core/shared";
import {
  AppearanceMenuRow,
  AppSwitcher,
  Avatar,
  AvatarFallback,
  AvatarImage,
  Button,
  Checkbox,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  initials,
  Input,
  responseJson,
  Tabs,
  TabsList,
  TabsTrigger,
  useAuth,
  useConfirm,
  useWorkspaceBrand,
  WorkspaceLogo,
} from "@open-workspace/core/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CalendarCheck,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  EllipsisVertical,
  FileUp,
  Link2,
  Link2Off,
  LogOut,
  Plus,
  Settings,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useNavigate } from "react-router";
import { toast } from "sonner";

import { CALENDAR_MODULE } from "../shared/module";
import { browserTimeZone, calendarKeys, copyText, routes } from "./api";
import type { CalendarItem, CalendarOccurrence } from "./api";
import { BookingPanel } from "./booking-panel";
import {
  addDays,
  addMonths,
  atHour,
  formatDate,
  isSameDay,
  startOfDay,
  startOfMonth,
  startOfWeek,
} from "./dates";
import { EventDialog } from "./event-dialog";

const views = ["month", "week", "agenda"] as const;

type CalendarView = (typeof views)[number];

const HOUR_HEIGHT = 48;
const AGENDA_DAYS = 30;

/** Local dates an occurrence covers; all-day events keep their UTC date. */
function occurrenceBounds(occurrence: CalendarOccurrence) {
  if (!occurrence.allDay) {
    return { start: occurrence.startsAt, end: occurrence.endsAt };
  }

  const local = (ms: number) => {
    const date = new Date(ms);

    return new Date(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate()
    ).getTime();
  };

  return { start: local(occurrence.startsAt), end: local(occurrence.endsAt) };
}

function coversDay(occurrence: CalendarOccurrence, day: Date) {
  const { start, end } = occurrenceBounds(occurrence);
  const dayStart = startOfDay(day).getTime();
  const dayEnd = addDays(startOfDay(day), 1).getTime();

  return start < dayEnd && Math.max(end, start + 1) > dayStart;
}

function visibleRange(view: CalendarView, cursor: Date) {
  if (view === "month") {
    const from = startOfWeek(startOfMonth(cursor));
    const last = addDays(addMonths(cursor, 1), -1);

    return { from, to: addDays(startOfWeek(last), 7) };
  }

  if (view === "week") {
    const from = startOfWeek(cursor);

    return { from, to: addDays(from, 7) };
  }

  const from = startOfDay(cursor);

  return { from, to: addDays(from, AGENDA_DAYS) };
}

function timeLabel(occurrence: CalendarOccurrence) {
  return occurrence.allDay
    ? "All day"
    : formatDate(occurrence.startsAt, "time");
}

function isView(value: unknown): value is CalendarView {
  return views.some((view) => view === value);
}

/** The workspace's logo and name, then the app switcher, as every app's header starts. */
function ProductMark() {
  const brand = useWorkspaceBrand();

  return (
    <span className="flex min-w-0 items-center gap-2.5">
      <WorkspaceLogo src={brand.logoUrl} flat />
      <span className="flex min-w-0 items-center gap-2 text-[14px] leading-none tracking-[-0.015em]">
        <span className="hidden truncate font-semibold sm:inline">
          {brand.name}
        </span>
        <span className="bg-border hidden h-3.5 w-px shrink-0 sm:block" />
        <AppSwitcher current={CALENDAR_MODULE} />
      </span>
    </span>
  );
}

function AccountMenu() {
  const auth = useAuth();
  const navigate = useNavigate();
  const { user } = auth;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`Account: ${user?.name ?? "signed in"}`}
        className="hover:bg-foreground/[0.05] focus-visible:ring-ring aria-expanded:bg-foreground/[0.05] flex size-9 items-center justify-center rounded-full transition-colors outline-none focus-visible:ring-2"
      >
        <Avatar className="size-8">
          <AvatarImage src={avatarSrc(user)} />
          <AvatarFallback className="bg-primary/12 text-primary text-[11px] font-semibold">
            {initials(user?.name ?? "?")}
          </AvatarFallback>
        </Avatar>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={8} className="w-60">
        <p className="truncate px-2 py-2 text-[13px] font-semibold">
          {user?.name}
        </p>
        <DropdownMenuSeparator />
        <AppearanceMenuRow />
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => navigate("/settings")}>
          <Settings />
          Settings
        </DropdownMenuItem>
        {user?.permissions.length ? (
          <DropdownMenuItem onClick={() => navigate("/admin")}>
            <ShieldCheck />
            Administration
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          onClick={() => void auth.logout()}
        >
          <LogOut />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The app, at /calendar: month, week and agenda views of the person's calendars. */
export function CalendarPage() {
  const client = useQueryClient();
  const [view, setView] = useState<CalendarView>("month");
  const [cursor, setCursor] = useState(() => new Date());
  // ponytail: "today" is set when the page opens and on Today; a tab left
  // open past midnight highlights yesterday until then.
  const [today, setToday] = useState(() => new Date());

  const [dialog, setDialog] = useState<{
    occurrence: CalendarOccurrence | null;
    start: number;
  } | null>(null);

  const [bookingOpen, setBookingOpen] = useState(false);
  const range = visibleRange(view, cursor);

  const calendars = useQuery({
    queryKey: calendarKeys.calendars,
    queryFn: async () =>
      (await responseJson(await routes.calendars.$get())).calendars,
  });

  const events = useQuery({
    queryKey: [
      ...calendarKeys.events,
      range.from.getTime(),
      range.to.getTime(),
    ],
    queryFn: async () =>
      (
        await responseJson(
          await routes.events.$get({
            query: {
              from: String(range.from.getTime()),
              to: String(range.to.getTime()),
            },
          })
        )
      ).events,
    placeholderData: (previous) => previous,
  });

  const colors = useMemo(
    () => new Map((calendars.data ?? []).map((item) => [item.id, item.color])),
    [calendars.data]
  );

  const shown = useMemo(() => {
    const visible = new Set(
      (calendars.data ?? [])
        .filter((item) => item.visible)
        .map((item) => item.id)
    );

    return (events.data ?? []).filter((item) => visible.has(item.calendarId));
  }, [calendars.data, events.data]);

  const step = (direction: 1 | -1) =>
    setCursor((current) => {
      if (view === "month") return addMonths(current, direction);

      return addDays(current, direction * (view === "week" ? 7 : AGENDA_DAYS));
    });

  const title =
    view === "month"
      ? formatDate(cursor, "monthYear")
      : `${formatDate(range.from, "dayMonth")} – ${formatDate(addDays(range.to, -1), "dayMonthYear")}`;

  const createAt = (start: Date) =>
    setDialog({ occurrence: null, start: start.getTime() });

  const open = (occurrence: CalendarOccurrence) =>
    setDialog({ occurrence, start: occurrence.startsAt });

  const createNow = () => createAt(atHour(cursor, 9));

  return (
    <div className="bg-background flex h-dvh flex-col">
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 px-3 lg:px-4">
        <ProductMark />
        <AccountMenu />
      </header>
      <div className="border-border bg-surface flex shrink-0 flex-wrap items-center gap-2 border-y px-3 py-2 sm:px-4">
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            const now = new Date();
            setToday(now);
            setCursor(now);
          }}
        >
          Today
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Previous"
          onClick={() => step(-1)}
        >
          <ChevronLeft />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Next"
          onClick={() => step(1)}
        >
          <ChevronRight />
        </Button>
        <h1 className="min-w-0 truncate text-sm font-semibold sm:text-base">
          {title}
        </h1>
        <div className="ml-auto flex items-center gap-2">
          <Tabs
            value={view}
            onValueChange={(value) => {
              if (isView(value)) setView(value);
            }}
          >
            <TabsList>
              <TabsTrigger value="month">Month</TabsTrigger>
              <TabsTrigger value="week">Week</TabsTrigger>
              <TabsTrigger value="agenda">Agenda</TabsTrigger>
            </TabsList>
          </Tabs>
          <Button
            variant="outline"
            size="sm"
            aria-label="Booking pages"
            onClick={() => setBookingOpen(true)}
          >
            <CalendarCheck />
            <span className="hidden sm:inline">Booking pages</span>
          </Button>
          <Button
            size="sm"
            aria-label="New event"
            disabled={!calendars.data?.length}
            onClick={createNow}
          >
            <Plus />
            <span className="hidden sm:inline">New event</span>
          </Button>
        </div>
      </div>
      <div className="flex min-h-0 flex-1">
        <aside className="border-border bg-surface hidden w-64 shrink-0 overflow-y-auto border-r p-4 lg:block">
          <CalendarList calendars={calendars.data ?? []} />
        </aside>
        <main
          className="min-w-0 flex-1 overflow-auto"
          aria-busy={events.isFetching}
        >
          {view === "month" ? (
            <MonthView
              today={today}
              cursor={cursor}
              events={shown}
              colors={colors}
              onCreate={createAt}
              onOpen={open}
              onShowDay={(day) => {
                setCursor(day);
                setView("agenda");
              }}
            />
          ) : null}
          {view === "week" ? (
            <WeekView
              today={today}
              from={range.from}
              events={shown}
              colors={colors}
              onCreate={createAt}
              onOpen={open}
            />
          ) : null}
          {view === "agenda" ? (
            <AgendaView
              today={today}
              from={range.from}
              events={shown}
              colors={colors}
              onOpen={open}
            />
          ) : null}
          <div className="border-border border-t p-4 lg:hidden">
            <CalendarList calendars={calendars.data ?? []} />
          </div>
        </main>
      </div>
      <BookingPanel
        open={bookingOpen}
        onOpenChange={setBookingOpen}
        calendars={calendars.data ?? []}
      />
      <EventDialog
        open={dialog !== null}
        occurrence={dialog?.occurrence ?? null}
        start={dialog?.start ?? 0}
        calendars={calendars.data ?? []}
        onOpenChange={(next) => {
          if (!next) setDialog(null);
          void client.invalidateQueries({ queryKey: calendarKeys.events });
        }}
      />
    </div>
  );
}

type ViewProps = {
  today: Date;
  events: CalendarOccurrence[];
  colors: Map<string, string>;
  onOpen: (occurrence: CalendarOccurrence) => void;
};

function EventChip({
  occurrence,
  color,
  onOpen,
}: {
  occurrence: CalendarOccurrence;
  color: string | undefined;
  onOpen: (occurrence: CalendarOccurrence) => void;
}) {
  return (
    <button
      type="button"
      className={cn(
        "hover:bg-accent flex w-full min-w-0 items-center gap-1.5 rounded px-1.5 py-0.5 text-left text-xs",
        occurrence.status === "cancelled" && "line-through opacity-60"
      )}
      onClick={(event) => {
        event.stopPropagation();
        onOpen(occurrence);
      }}
    >
      <span
        className="size-2 shrink-0 rounded-full"
        style={{ background: color }}
      />
      <span className="text-muted-foreground shrink-0 tabular-nums">
        {timeLabel(occurrence)}
      </span>
      <span className="truncate font-medium">{occurrence.title}</span>
    </button>
  );
}

function MonthView({
  today,
  cursor,
  events,
  colors,
  onCreate,
  onOpen,
  onShowDay,
}: ViewProps & {
  cursor: Date;
  onCreate: (start: Date) => void;
  onShowDay: (day: Date) => void;
}) {
  const { from, to } = visibleRange("month", cursor);
  const count = Math.round((to.getTime() - from.getTime()) / 86_400_000);

  const days = Array.from({ length: count }, (_, index) =>
    addDays(from, index)
  );

  return (
    <div className="grid min-h-full min-w-[42rem] auto-rows-[minmax(6.5rem,1fr)] grid-cols-7 grid-rows-[auto]">
      {days.slice(0, 7).map((day) => (
        <div
          key={`head-${day.getTime()}`}
          className="border-border text-muted-foreground border-b px-2 py-1.5 text-xs font-semibold"
        >
          {formatDate(day, "weekday")}
        </div>
      ))}
      {days.map((day) => {
        const dayEvents = events
          .filter((item) => coversDay(item, day))
          .toSorted(
            (a, b) =>
              Number(b.allDay) - Number(a.allDay) || a.startsAt - b.startsAt
          );

        return (
          <div
            key={day.getTime()}
            role="button"
            tabIndex={0}
            aria-label={`New event on ${formatDate(day, "full")}`}
            className={cn(
              "border-border hover:bg-accent/40 focus-visible:bg-accent/40 min-w-0 cursor-pointer border-r border-b p-1 outline-none",
              day.getMonth() !== cursor.getMonth() &&
                "bg-surface-sunken/60 text-muted-foreground"
            )}
            onClick={() => onCreate(atHour(day, 9))}
            onKeyDown={(event) => {
              if (event.key === "Enter") onCreate(atHour(day, 9));
            }}
          >
            <div
              className={cn(
                "mb-0.5 grid size-6 place-items-center rounded-full text-xs tabular-nums",
                isSameDay(day, today) &&
                  "bg-primary text-primary-foreground font-semibold"
              )}
            >
              {day.getDate()}
            </div>
            {dayEvents.slice(0, 3).map((item) => (
              <EventChip
                key={`${item.eventId}-${item.startsAt}`}
                occurrence={item}
                color={colors.get(item.calendarId)}
                onOpen={onOpen}
              />
            ))}
            {dayEvents.length > 3 ? (
              <button
                type="button"
                className="text-muted-foreground px-1.5 text-xs font-medium hover:underline"
                onClick={(event) => {
                  event.stopPropagation();
                  onShowDay(day);
                }}
              >
                +{dayEvents.length - 3} more
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/** Greedy lanes, so overlapping events sit side by side. */
function layoutDay(events: CalendarOccurrence[], day: Date) {
  const dayStart = startOfDay(day).getTime();
  const dayEnd = addDays(startOfDay(day), 1).getTime();

  const items = events
    .map((occurrence) => ({
      occurrence,
      start: Math.max(occurrence.startsAt, dayStart),
      end: Math.min(
        Math.max(occurrence.endsAt, occurrence.startsAt + 15 * 60_000),
        dayEnd
      ),
      lane: 0,
    }))
    .toSorted((a, b) => a.start - b.start || b.end - a.end);

  const laneEnds: number[] = [];

  for (const item of items) {
    const free = laneEnds.findIndex((end) => end <= item.start);
    item.lane = free === -1 ? laneEnds.length : free;
    laneEnds[item.lane] = item.end;
  }

  return { items, lanes: Math.max(1, laneEnds.length), dayStart };
}

function WeekView({
  today,
  from,
  events,
  colors,
  onCreate,
  onOpen,
}: ViewProps & { from: Date; onCreate: (start: Date) => void }) {
  const days = Array.from({ length: 7 }, (_, index) => addDays(from, index));
  const hours = Array.from({ length: 24 }, (_, hour) => hour);

  return (
    <div className="min-w-[48rem]">
      <div className="border-border bg-surface sticky top-0 z-10 grid grid-cols-[3.5rem_repeat(7,1fr)] border-b">
        <div />
        {days.map((day) => (
          <div
            key={day.getTime()}
            className="border-border border-l px-2 py-1.5 text-xs"
          >
            <span className="text-muted-foreground font-semibold">
              {formatDate(day, "weekday")}{" "}
            </span>
            <span
              className={cn(
                "tabular-nums",
                isSameDay(day, today) && "text-primary font-bold"
              )}
            >
              {day.getDate()}
            </span>
            <div className="mt-1 space-y-0.5">
              {events
                .filter((item) => item.allDay && coversDay(item, day))
                .map((item) => (
                  <EventChip
                    key={`${item.eventId}-${item.startsAt}`}
                    occurrence={item}
                    color={colors.get(item.calendarId)}
                    onOpen={onOpen}
                  />
                ))}
            </div>
          </div>
        ))}
      </div>
      <div className="grid grid-cols-[3.5rem_repeat(7,1fr)]">
        <div>
          {hours.map((hour) => (
            <div
              key={hour}
              className="text-muted-foreground pr-2 text-right text-[11px]"
              style={{ height: HOUR_HEIGHT }}
            >
              {hour ? formatDate(atHour(from, hour), "time") : ""}
            </div>
          ))}
        </div>
        {days.map((day) => {
          const { items, lanes, dayStart } = layoutDay(
            events.filter((item) => !item.allDay && coversDay(item, day)),
            day
          );

          return (
            <div
              key={day.getTime()}
              className="border-border relative border-l"
            >
              {hours.map((hour) => (
                <button
                  key={hour}
                  type="button"
                  aria-label={`New event on ${formatDate(day, "full")} at ${formatDate(atHour(day, hour), "time")}`}
                  className="border-border/60 hover:bg-accent/40 block w-full border-b"
                  style={{ height: HOUR_HEIGHT }}
                  onClick={() => onCreate(atHour(day, hour))}
                />
              ))}
              {items.map(({ occurrence, start, end, lane }) => (
                <button
                  key={`${occurrence.eventId}-${occurrence.startsAt}`}
                  type="button"
                  className={cn(
                    "border-surface absolute overflow-hidden rounded-md border px-1.5 py-0.5 text-left text-[11px] leading-tight text-white shadow-xs",
                    occurrence.status === "cancelled" &&
                      "line-through opacity-60"
                  )}
                  style={{
                    top: ((start - dayStart) / 3_600_000) * HOUR_HEIGHT,
                    height: Math.max(
                      18,
                      ((end - start) / 3_600_000) * HOUR_HEIGHT
                    ),
                    left: `${(lane / lanes) * 100}%`,
                    width: `${100 / lanes}%`,
                    background: colors.get(occurrence.calendarId),
                  }}
                  onClick={() => onOpen(occurrence)}
                >
                  <span className="block truncate font-semibold">
                    {occurrence.title}
                  </span>
                  <span className="block truncate opacity-90">
                    {formatDate(occurrence.startsAt, "time")}
                  </span>
                </button>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function AgendaView({
  today,
  from,
  events,
  colors,
  onOpen,
}: ViewProps & { from: Date }) {
  const days = Array.from({ length: AGENDA_DAYS }, (_, index) =>
    addDays(from, index)
  )
    .map((day) => ({
      day,
      items: events.filter((item) => coversDay(item, day)),
    }))
    .filter((entry) => entry.items.length);

  if (!days.length) {
    return (
      <p className="text-muted-foreground p-8 text-center text-sm">
        No events in the next {AGENDA_DAYS} days.
      </p>
    );
  }

  return (
    <div className="divide-border mx-auto max-w-3xl divide-y px-4">
      {days.map(({ day, items }) => (
        <section key={day.getTime()} className="flex gap-4 py-3">
          <h2
            className={cn(
              "w-28 shrink-0 text-sm font-semibold",
              isSameDay(day, today) && "text-primary"
            )}
          >
            {formatDate(day, "weekdayDayMonth")}
          </h2>
          <ul className="min-w-0 flex-1 space-y-1">
            {items.map((item) => (
              <li key={`${item.eventId}-${item.startsAt}`}>
                <button
                  type="button"
                  className="hover:bg-accent flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-left text-sm"
                  onClick={() => onOpen(item)}
                >
                  <span
                    className="size-2.5 shrink-0 rounded-full"
                    style={{ background: colors.get(item.calendarId) }}
                  />
                  <span className="text-muted-foreground w-32 shrink-0 tabular-nums">
                    {item.allDay
                      ? "All day"
                      : `${formatDate(item.startsAt, "time")} – ${formatDate(item.endsAt, "time")}`}
                  </span>
                  <span className="min-w-0 truncate font-medium">
                    {item.title}
                  </span>
                  {item.location ? (
                    <span className="text-muted-foreground hidden truncate sm:inline">
                      {item.location}
                    </span>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function CalendarList({ calendars }: { calendars: CalendarItem[] }) {
  const client = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const [name, setName] = useState("");
  const [color, setColor] = useState("#16a34a");
  const [feed, setFeed] = useState<{ name: string; url: string } | null>(null);
  const importInput = useRef<HTMLInputElement>(null);
  const [importTarget, setImportTarget] = useState<string | null>(null);

  const refresh = () =>
    client.invalidateQueries({ queryKey: calendarKeys.all });

  const onError = (error: Error) => toast.error(error.message);
  const calendarRoute = routes.calendars[":calendarId"];

  const create = useMutation({
    mutationFn: async () =>
      responseJson(await routes.calendars.$post({ json: { name, color } })),
    onSuccess: async () => {
      setName("");
      await refresh();
    },
    onError,
  });

  const patch = useMutation({
    mutationFn: async (input: {
      id: string;
      visible?: boolean;
      color?: string;
    }) => {
      const { id, ...json } = input;

      return responseJson(
        await calendarRoute.$patch({ param: { calendarId: id }, json })
      );
    },
    onSuccess: refresh,
    onError,
  });

  const remove = useMutation({
    mutationFn: async (id: string) =>
      responseJson(await calendarRoute.$delete({ param: { calendarId: id } })),
    onSuccess: refresh,
    onError,
  });

  const makeFeed = useMutation({
    mutationFn: async (calendar: CalendarItem) => ({
      name: calendar.name,
      url: (
        await responseJson(
          await calendarRoute.feed.$post({ param: { calendarId: calendar.id } })
        )
      ).feedUrl,
    }),
    onSuccess: async (made) => {
      setFeed(made);
      await refresh();
    },
    onError,
  });

  const revokeFeed = useMutation({
    mutationFn: async (id: string) =>
      responseJson(
        await calendarRoute.feed.$delete({ param: { calendarId: id } })
      ),
    onSuccess: async () => {
      toast.success("Feed URL turned off");
      await refresh();
    },
    onError,
  });

  const importIcs = useMutation({
    mutationFn: async (input: { id: string; file: File }) =>
      responseJson(
        await calendarRoute.import.$post({
          param: { calendarId: input.id },
          json: { ics: await input.file.text(), timeZone: browserTimeZone },
        })
      ),
    onSuccess: async (report) => {
      const skipped = report.skipped.length;

      toast.success(
        `Imported ${report.imported} event${report.imported === 1 ? "" : "s"}`,
        {
          description: skipped
            ? `Skipped ${skipped}: ${report.skipped
                .slice(0, 3)
                .map(
                  (item) =>
                    `${item.title ?? item.uid ?? "event"} (${item.reason})`
                )
                .join("; ")}`
            : undefined,
        }
      );
      await refresh();
    },
    onError,
  });

  function submit(event: FormEvent) {
    event.preventDefault();

    if (name.trim()) create.mutate();
  }

  async function deleteCalendar(calendar: CalendarItem) {
    const confirmed = await confirm({
      title: `Delete “${calendar.name}”?`,
      description:
        "Its events go with it, and bookings made into it are cancelled without telling the guests.",
      action: "Delete calendar",
      destructive: true,
    });

    if (confirmed) remove.mutate(calendar.id);
  }

  return (
    <div className="space-y-4">
      <h2 className="text-muted-foreground text-xs font-semibold tracking-wide uppercase">
        Calendars
      </h2>
      <ul className="space-y-1">
        {calendars.map((calendar) => (
          <li key={calendar.id} className="flex items-center gap-2">
            <Checkbox
              aria-label={`Show ${calendar.name}`}
              checked={calendar.visible}
              style={{
                background: calendar.visible ? calendar.color : undefined,
                borderColor: calendar.color,
              }}
              onCheckedChange={(checked) =>
                patch.mutate({ id: calendar.id, visible: checked })
              }
            />
            <span className="min-w-0 flex-1 truncate text-sm">
              {calendar.name}
            </span>
            {calendar.hasFeed ? (
              <Link2
                className="text-muted-foreground size-3.5"
                aria-label="Has a feed URL"
              />
            ) : null}
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`${calendar.name} options`}
                  />
                }
              >
                <EllipsisVertical />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-60">
                <DropdownMenuItem onClick={() => makeFeed.mutate(calendar)}>
                  <Link2 />
                  {calendar.hasFeed ? "New feed URL" : "Make a feed URL"}
                </DropdownMenuItem>
                {calendar.hasFeed ? (
                  <DropdownMenuItem
                    onClick={() => revokeFeed.mutate(calendar.id)}
                  >
                    <Link2Off />
                    Turn off the feed URL
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem
                  onClick={() => {
                    setImportTarget(calendar.id);
                    importInput.current?.click();
                  }}
                >
                  <FileUp />
                  Import an .ics file
                </DropdownMenuItem>
                <DropdownMenuItem
                  render={
                    // oxlint-disable-next-line jsx-a11y/anchor-has-content -- the menu item renders its children into it
                    <a
                      aria-label="Export as .ics"
                      href={`/api/calendar/calendars/${encodeURIComponent(calendar.id)}/export`}
                      download
                    />
                  }
                >
                  <Download />
                  Export as .ics
                </DropdownMenuItem>
                <label className="flex items-center gap-2 px-2 py-1.5 text-sm">
                  <input
                    type="color"
                    aria-label={`${calendar.name} color`}
                    className="size-5 cursor-pointer rounded border-0 bg-transparent p-0"
                    defaultValue={calendar.color}
                    onChange={(event) =>
                      patch.mutate({
                        id: calendar.id,
                        color: event.target.value,
                      })
                    }
                  />
                  Color
                </label>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() => void deleteCalendar(calendar)}
                >
                  <Trash2 />
                  Delete calendar
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </li>
        ))}
      </ul>
      <form className="flex items-center gap-2" onSubmit={submit}>
        <input
          type="color"
          aria-label="New calendar color"
          className="border-border size-8 shrink-0 cursor-pointer rounded border bg-transparent p-0.5"
          value={color}
          onChange={(event) => setColor(event.target.value)}
        />
        <Input
          aria-label="New calendar name"
          maxLength={80}
          placeholder="New calendar"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <Button
          type="submit"
          size="icon"
          variant="outline"
          aria-label="Add calendar"
          disabled={!name.trim() || create.isPending}
        >
          <Plus />
        </Button>
      </form>
      <input
        ref={importInput}
        type="file"
        accept=".ics,text/calendar"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";

          if (file && importTarget) {
            importIcs.mutate({ id: importTarget, file });
          }
        }}
      />
      <Dialog
        open={feed !== null}
        onOpenChange={(next) => {
          if (!next) setFeed(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Feed URL for {feed?.name}</DialogTitle>
            <DialogDescription>
              Subscribe to it in a calendar app. Anyone with the link can read
              this calendar, so share it with care. It is shown only now; make a
              new one if you lose it, and the old one stops working.
            </DialogDescription>
          </DialogHeader>
          <Input readOnly value={feed?.url ?? ""} aria-label="Feed URL" />
          <DialogFooter>
            <Button
              onClick={async () => {
                if (feed && (await copyText(feed.url))) toast.success("Copied");
              }}
            >
              <Copy />
              Copy
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {dialog}
    </div>
  );
}
