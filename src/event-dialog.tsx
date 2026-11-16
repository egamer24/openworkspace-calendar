import {
  Button,
  cn,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  responseJson,
  Switch,
  Textarea,
} from "@open-workspace/core/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LoaderCircle, Trash2 } from "lucide-react";
import { useState } from "react";
import type { FormEvent } from "react";
import { toast } from "sonner";

import {
  calendarEditScopes,
  EVENT_DESCRIPTION_MAX,
  EVENT_LOCATION_MAX,
  EVENT_TITLE_MAX,
  formatRecurrenceRule,
  parseRecurrenceRule,
  recurrenceFrequencies,
  wallClock,
  weekdayCodes,
  zonedToUtc,
} from "../shared/calendar";
import type {
  CalendarEditScope,
  CalendarTransparency,
  RecurrenceFrequency,
  WeekdayCode,
} from "../shared/calendar";
import { browserTimeZone, calendarKeys, routes, selectClass } from "./api";
import type { CalendarItem, CalendarOccurrence } from "./api";
import { DAY } from "./dates";

const weekdayLabels: Record<WeekdayCode, string> = {
  MO: "Mon",
  TU: "Tue",
  WE: "Wed",
  TH: "Thu",
  FR: "Fri",
  SA: "Sat",
  SU: "Sun",
};

const repeatLabels = {
  none: "Does not repeat",
  daily: "Every day",
  weekdays: "Every weekday (Mon–Fri)",
  weekly: "Every week",
  monthly: "Every month",
  yearly: "Every year",
  custom: "Custom…",
} as const;

type RepeatPreset = keyof typeof repeatLabels;

const reminderLabels = new Map([
  ["none", "No reminder"],
  ["0", "At start time"],
  ["5", "5 minutes before"],
  ["10", "10 minutes before"],
  ["15", "15 minutes before"],
  ["30", "30 minutes before"],
  ["60", "1 hour before"],
  ["1440", "1 day before"],
]);

const scopeLabels: Record<CalendarEditScope, string> = {
  this: "This event",
  following: "This and following events",
  all: "All events",
};

const frequencyLabels: Record<RecurrenceFrequency, string> = {
  DAILY: "days",
  WEEKLY: "weeks",
  MONTHLY: "months",
  YEARLY: "years",
};

const ends = ["never", "until", "count"] as const;

const pad = (value: number) => String(value).padStart(2, "0");

const dateValue = (clock: { year: number; month: number; day: number }) =>
  `${clock.year}-${pad(clock.month)}-${pad(clock.day)}`;

const timeValue = (clock: { hour: number; minute: number }) =>
  `${pad(clock.hour)}:${pad(clock.minute)}`;

function parseDate(value: string) {
  const [year = 1970, month = 1, day = 1] = value.split("-").map(Number);

  return { year, month, day };
}

function parseTime(value: string) {
  const [hour = 0, minute = 0] = value.split(":").map(Number);

  return { hour, minute, second: 0 };
}

const timeZones = Intl.supportedValuesOf("timeZone");

type CustomRule = {
  freq: RecurrenceFrequency;
  interval: number;
  byDay: WeekdayCode[];
  ends: (typeof ends)[number];
  until: string;
  count: number;
};

type Draft = {
  title: string;
  calendarId: string;
  allDay: boolean;
  startDate: string;
  startTime: string;
  endDate: string;
  endTime: string;
  timeZone: string;
  location: string;
  description: string;
  repeat: RepeatPreset;
  custom: CustomRule;
  reminder: string;
  transparency: CalendarTransparency;
  /** Comma- or line-separated addresses. */
  attendees: string;
};

function pick<T extends string>(options: readonly T[], value: string) {
  return options.find((option) => option === value);
}

function attendeeAddresses(value: string) {
  return [
    ...new Set(
      value
        .split(/[\s,;]+/u)
        .map((item) => item.trim().toLowerCase())
        .filter((item) => item.includes("@"))
    ),
  ];
}

function weekdayOf(date: string): WeekdayCode {
  const { year, month, day } = parseDate(date);

  return (
    weekdayCodes[
      (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7
    ] ?? "MO"
  );
}

function ruleFromDraft(draft: Draft): string | null {
  const zone = draft.allDay ? "UTC" : draft.timeZone;

  switch (draft.repeat) {
    case "none": {
      return null;
    }

    case "daily": {
      return formatRecurrenceRule({ freq: "DAILY", interval: 1 });
    }

    case "weekdays": {
      return formatRecurrenceRule({
        freq: "WEEKLY",
        interval: 1,
        byDay: ["MO", "TU", "WE", "TH", "FR"],
      });
    }

    case "weekly": {
      return formatRecurrenceRule({
        freq: "WEEKLY",
        interval: 1,
        byDay: [weekdayOf(draft.startDate)],
      });
    }

    case "monthly": {
      return formatRecurrenceRule({
        freq: "MONTHLY",
        interval: 1,
        byMonthDay: [parseDate(draft.startDate).day],
      });
    }

    case "yearly": {
      return formatRecurrenceRule({ freq: "YEARLY", interval: 1 });
    }

    default: {
      const { custom } = draft;

      const untilMs = zonedToUtc(
        { ...parseDate(custom.until), hour: 23, minute: 59, second: 59 },
        zone
      );

      return formatRecurrenceRule({
        freq: custom.freq,
        interval: Math.max(1, Math.min(999, Math.round(custom.interval) || 1)),
        byDay:
          custom.freq === "WEEKLY" && custom.byDay.length
            ? weekdayCodes.filter((day) => custom.byDay.includes(day))
            : undefined,
        count:
          custom.ends === "count"
            ? Math.max(1, Math.round(custom.count) || 1)
            : undefined,
        until:
          custom.ends === "until"
            ? new Date(untilMs)
                .toISOString()
                .replaceAll(/[-:]/gu, "")
                .replace(/\.\d{3}/u, "")
            : undefined,
      });
    }
  }
}

/** The preset that would make exactly this rule, or "custom". */
function presetFor(rrule: string | null, draft: Draft): RepeatPreset {
  if (!rrule) return "none";
  const presets = ["daily", "weekdays", "weekly", "monthly", "yearly"] as const;

  return (
    presets.find((repeat) => ruleFromDraft({ ...draft, repeat }) === rrule) ??
    "custom"
  );
}

function initialDraft(
  occurrence: CalendarOccurrence | null,
  start: number,
  calendars: CalendarItem[]
): Draft {
  const timeZone = occurrence?.timeZone ?? browserTimeZone;
  const allDay = occurrence?.allDay ?? false;
  const startsAt = occurrence?.startsAt ?? start;
  const endsAt = occurrence?.endsAt ?? start + 3_600_000;
  const zone = allDay ? "UTC" : timeZone;
  const startClock = wallClock(startsAt, zone);
  const endClock = wallClock(allDay ? endsAt - DAY : endsAt, zone);

  const parsed = occurrence?.rrule
    ? parseRecurrenceRule(occurrence.rrule)
    : null;

  const rule = parsed && "rule" in parsed ? parsed.rule : null;
  const startDate = dateValue(startClock);

  const until = rule?.until
    ? dateValue(
        wallClock(
          Date.parse(
            rule.until.replace(
              /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u,
              "$1-$2-$3T$4:$5:$6Z"
            )
          ),
          zone
        )
      )
    : startDate;

  const draft: Draft = {
    title: occurrence?.title ?? "",
    calendarId:
      occurrence?.calendarId ??
      calendars.find((item) => item.visible)?.id ??
      calendars[0]?.id ??
      "",
    allDay,
    startDate,
    startTime: timeValue(startClock),
    endDate: dateValue(endClock),
    endTime: timeValue(endClock),
    timeZone,
    location: occurrence?.location ?? "",
    description: occurrence?.description ?? "",
    repeat: "custom",
    custom: {
      freq: rule?.freq ?? "WEEKLY",
      interval: rule?.interval ?? 1,
      byDay: rule?.byDay?.flatMap((day) => pick(weekdayCodes, day) ?? []) ?? [
        weekdayOf(startDate),
      ],
      ends: rule?.until ? "until" : rule?.count ? "count" : "never",
      until,
      count: rule?.count ?? 10,
    },
    reminder: occurrence ? String(occurrence.reminders[0] ?? "none") : "10",
    transparency: occurrence?.transparency ?? "busy",
    attendees:
      occurrence?.attendees.map((attendee) => attendee.address).join(", ") ??
      "",
  };

  return { ...draft, repeat: presetFor(occurrence?.rrule ?? null, draft) };
}

function timesFromDraft(draft: Draft) {
  if (draft.allDay) {
    const from = parseDate(draft.startDate);
    const to = parseDate(draft.endDate);

    return {
      startsAt: Date.UTC(from.year, from.month - 1, from.day),
      endsAt: Date.UTC(to.year, to.month - 1, to.day) + DAY,
    };
  }

  return {
    startsAt: zonedToUtc(
      { ...parseDate(draft.startDate), ...parseTime(draft.startTime) },
      draft.timeZone
    ),
    endsAt: zonedToUtc(
      { ...parseDate(draft.endDate), ...parseTime(draft.endTime) },
      draft.timeZone
    ),
  };
}

/** Creates an event, or changes an occurrence (with how far the change reaches). */
export function EventDialog({
  open,
  occurrence,
  start,
  calendars,
  onOpenChange,
}: {
  open: boolean;
  /** Editing this occurrence; null creates a new event. */
  occurrence: CalendarOccurrence | null;
  /** Suggested start for a new event. */
  start: number;
  calendars: CalendarItem[];
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-xl">
        {open ? (
          <EventForm
            key={`${occurrence?.eventId ?? "new"}-${occurrence?.startsAt ?? start}`}
            occurrence={occurrence}
            start={start}
            calendars={calendars}
            onDone={() => onOpenChange(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function EventForm({
  occurrence,
  start,
  calendars,
  onDone,
}: {
  occurrence: CalendarOccurrence | null;
  start: number;
  calendars: CalendarItem[];
  onDone: () => void;
}) {
  const client = useQueryClient();

  const [draft, setDraft] = useState(() =>
    initialDraft(occurrence, start, calendars)
  );

  const recurring = Boolean(occurrence?.seriesId);
  const [scope, setScope] = useState<CalendarEditScope>("this");
  const [repeatTouched, setRepeatTouched] = useState(false);

  const update = (patch: Partial<Draft>) => {
    if ("repeat" in patch || "custom" in patch) setRepeatTouched(true);
    setDraft((current) => ({ ...current, ...patch }));
  };

  const rrule = ruleFromDraft(draft);

  // A rule the editor can't express exactly stays as it is unless edited.
  const ruleChanged = occurrence
    ? repeatTouched && rrule !== (occurrence.rrule ?? null)
    : true;

  const effectiveScope = ruleChanged && scope === "this" ? "all" : scope;

  const done = async () => {
    await client.invalidateQueries({ queryKey: calendarKeys.all });
    onDone();
  };

  const save = useMutation({
    mutationFn: async () => {
      const times = timesFromDraft(draft);

      if (times.endsAt < times.startsAt) {
        throw new Error("The event ends before it starts");
      }

      const reminders =
        draft.reminder === "none" ? [] : [Number(draft.reminder)];

      const known = new Map(
        (occurrence?.attendees ?? []).map((item) => [item.address, item])
      );

      const fields = {
        title: draft.title.trim() || "(no title)",
        location: draft.location,
        description: draft.description,
        allDay: draft.allDay,
        timeZone: draft.timeZone,
        transparency: draft.transparency,
        // Guests who stay keep their recorded answer.
        attendees: attendeeAddresses(draft.attendees).map(
          (address) => known.get(address) ?? { address }
        ),
        ...times,
      };

      if (!occurrence) {
        return responseJson(
          await routes.events.$post({
            json: { ...fields, calendarId: draft.calendarId, rrule, reminders },
          })
        );
      }

      return responseJson(
        await routes.events[":eventId"].$patch({
          param: { eventId: occurrence.eventId },
          json: {
            ...fields,
            calendarId:
              draft.calendarId === occurrence.calendarId
                ? undefined
                : draft.calendarId,
            rrule: ruleChanged ? rrule : undefined,
            reminders:
              reminders.join(",") === occurrence.reminders.join(",")
                ? undefined
                : reminders,
            scope: recurring ? effectiveScope : undefined,
            occurrenceStart: recurring
              ? (occurrence.occurrenceStart ?? undefined)
              : undefined,
          },
        })
      );
    },
    onSuccess: done,
    onError: (error) => toast.error(error.message),
  });

  const remove = useMutation({
    mutationFn: async (target: CalendarOccurrence) =>
      responseJson(
        await routes.events[":eventId"].$delete({
          param: { eventId: target.eventId },
          query: recurring
            ? {
                scope,
                occurrenceStart:
                  target.occurrenceStart === null
                    ? undefined
                    : String(target.occurrenceStart),
              }
            : {},
        })
      ),
    onSuccess: done,
    onError: (error) => toast.error(error.message),
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    save.mutate();
  }

  const pending = save.isPending || remove.isPending;

  return (
    <form className="space-y-4" onSubmit={submit}>
      <DialogHeader>
        <DialogTitle>{occurrence ? "Edit event" : "New event"}</DialogTitle>
      </DialogHeader>
      <Input
        aria-label="Title"
        autoFocus
        maxLength={EVENT_TITLE_MAX}
        placeholder="Add title"
        value={draft.title}
        onChange={(event) => update({ title: event.target.value })}
      />

      <div className="flex items-center justify-between gap-3">
        <Label htmlFor="event-all-day">All day</Label>
        <Switch
          id="event-all-day"
          aria-label="All day"
          checked={draft.allDay}
          onCheckedChange={(checked) => update({ allDay: checked })}
        />
      </div>

      <div className="grid grid-cols-[1fr_auto] gap-2 sm:grid-cols-[1fr_auto_1fr_auto]">
        <Input
          type="date"
          aria-label="Start date"
          required
          value={draft.startDate}
          onChange={(event) => {
            const { value } = event.target;

            if (value) {
              update({
                startDate: value,
                endDate: value > draft.endDate ? value : draft.endDate,
              });
            }
          }}
        />
        <Input
          type="time"
          aria-label="Start time"
          className={cn(draft.allDay && "invisible")}
          disabled={draft.allDay}
          required={!draft.allDay}
          value={draft.startTime}
          onChange={(event) => update({ startTime: event.target.value })}
        />
        <Input
          type="date"
          aria-label="End date"
          required
          min={draft.startDate}
          value={draft.endDate}
          onChange={(event) => {
            if (event.target.value) update({ endDate: event.target.value });
          }}
        />
        <Input
          type="time"
          aria-label="End time"
          className={cn(draft.allDay && "invisible")}
          disabled={draft.allDay}
          required={!draft.allDay}
          value={draft.endTime}
          onChange={(event) => update({ endTime: event.target.value })}
        />
      </div>

      {draft.allDay ? null : (
        <div className="space-y-1.5">
          <Label htmlFor="event-time-zone">Time zone</Label>
          <select
            id="event-time-zone"
            className={selectClass}
            value={draft.timeZone}
            onChange={(event) => update({ timeZone: event.target.value })}
          >
            {(timeZones.includes(draft.timeZone)
              ? timeZones
              : [draft.timeZone, ...timeZones]
            ).map((zone) => (
              <option key={zone} value={zone}>
                {zone}
              </option>
            ))}
          </select>
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="event-repeat">Repeat</Label>
          <select
            id="event-repeat"
            className={selectClass}
            value={draft.repeat}
            onChange={(event) => {
              const repeat = pick(
                Object.keys(repeatLabels).filter(
                  (key): key is RepeatPreset => key in repeatLabels
                ),
                event.target.value
              );

              if (repeat) update({ repeat });
            }}
          >
            {Object.entries(repeatLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="event-calendar">Calendar</Label>
          <select
            id="event-calendar"
            className={selectClass}
            value={draft.calendarId}
            onChange={(event) => update({ calendarId: event.target.value })}
          >
            {calendars.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {draft.repeat === "custom" ? (
        <RecurrenceEditor
          value={draft.custom}
          onChange={(custom) => update({ custom })}
        />
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="event-reminder">Reminder</Label>
          <select
            id="event-reminder"
            className={selectClass}
            value={draft.reminder}
            onChange={(event) => update({ reminder: event.target.value })}
          >
            {reminderLabels.has(draft.reminder) ? null : (
              <option value={draft.reminder}>
                {draft.reminder} minutes before
              </option>
            )}
            {[...reminderLabels].map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <p className="text-muted-foreground text-xs">
            Calendar apps subscribed to a feed remind you.
          </p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="event-show-as">Show as</Label>
          <select
            id="event-show-as"
            className={selectClass}
            value={draft.transparency}
            onChange={(event) =>
              update({
                transparency: event.target.value === "free" ? "free" : "busy",
              })
            }
          >
            <option value="busy">Busy</option>
            <option value="free">Free</option>
          </select>
        </div>
      </div>

      <Input
        aria-label="Location"
        maxLength={EVENT_LOCATION_MAX}
        placeholder="Location"
        value={draft.location}
        onChange={(event) => update({ location: event.target.value })}
      />
      <div className="space-y-1.5">
        <Label htmlFor="event-attendees">Guests</Label>
        <Input
          id="event-attendees"
          placeholder="Email addresses, separated by commas"
          value={draft.attendees}
          onChange={(event) => update({ attendees: event.target.value })}
        />
        <p className="text-muted-foreground text-xs">
          Recorded on the event and in its .ics; nobody is emailed.
        </p>
      </div>

      <Textarea
        aria-label="Description"
        maxLength={EVENT_DESCRIPTION_MAX}
        placeholder="Description"
        rows={3}
        value={draft.description}
        onChange={(event) => update({ description: event.target.value })}
      />

      {recurring ? (
        <div className="space-y-1.5">
          <Label htmlFor="event-scope">Apply changes to</Label>
          <select
            id="event-scope"
            className={selectClass}
            value={effectiveScope}
            onChange={(event) => {
              const next = pick(calendarEditScopes, event.target.value);

              if (next) setScope(next);
            }}
          >
            {calendarEditScopes.map((value) => (
              <option
                key={value}
                value={value}
                disabled={value === "this" && ruleChanged}
              >
                {scopeLabels[value]}
              </option>
            ))}
          </select>
        </div>
      ) : null}

      <DialogFooter className="sm:justify-between">
        {occurrence ? (
          <Button
            type="button"
            variant="destructive"
            disabled={pending}
            onClick={() => remove.mutate(occurrence)}
          >
            {remove.isPending ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <Trash2 />
            )}
            Delete
          </Button>
        ) : (
          <span />
        )}
        <div className="flex gap-2">
          <Button type="button" variant="outline" onClick={onDone}>
            Cancel
          </Button>
          <Button type="submit" disabled={pending || !draft.calendarId}>
            {save.isPending ? <LoaderCircle className="animate-spin" /> : null}
            Save
          </Button>
        </div>
      </DialogFooter>
    </form>
  );
}

function RecurrenceEditor({
  value,
  onChange,
}: {
  value: CustomRule;
  onChange: (value: CustomRule) => void;
}) {
  const set = (patch: Partial<CustomRule>) => onChange({ ...value, ...patch });

  return (
    <fieldset className="border-border space-y-3 rounded-lg border p-3">
      <legend className="text-muted-foreground px-1 text-xs font-semibold">
        Custom recurrence
      </legend>
      <div className="flex items-center gap-2 text-sm">
        <span>Every</span>
        <Input
          type="number"
          aria-label="Repeat interval"
          className="w-20"
          min={1}
          max={999}
          value={value.interval}
          onChange={(event) => set({ interval: Number(event.target.value) })}
        />
        <select
          aria-label="Repeat unit"
          className={cn(selectClass, "w-32")}
          value={value.freq}
          onChange={(event) => {
            const freq = pick(recurrenceFrequencies, event.target.value);

            if (freq) set({ freq });
          }}
        >
          {recurrenceFrequencies.map((freq) => (
            <option key={freq} value={freq}>
              {frequencyLabels[freq]}
            </option>
          ))}
        </select>
      </div>
      {value.freq === "WEEKLY" ? (
        <div
          className="flex flex-wrap gap-1"
          role="group"
          aria-label="Repeat on"
        >
          {weekdayCodes.map((day) => {
            const active = value.byDay.includes(day);

            return (
              <Button
                key={day}
                type="button"
                size="xs"
                variant={active ? "default" : "outline"}
                aria-pressed={active}
                onClick={() =>
                  set({
                    byDay: active
                      ? value.byDay.filter((item) => item !== day)
                      : [...value.byDay, day],
                  })
                }
              >
                {weekdayLabels[day]}
              </Button>
            );
          })}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span>Ends</span>
        <select
          aria-label="Ends"
          className={cn(selectClass, "w-32")}
          value={value.ends}
          onChange={(event) => {
            const next = pick(ends, event.target.value);

            if (next) set({ ends: next });
          }}
        >
          <option value="never">Never</option>
          <option value="until">On date</option>
          <option value="count">After</option>
        </select>
        {value.ends === "until" ? (
          <Input
            type="date"
            aria-label="Last date"
            className="w-44"
            value={value.until}
            onChange={(event) => {
              if (event.target.value) set({ until: event.target.value });
            }}
          />
        ) : null}
        {value.ends === "count" ? (
          <>
            <Input
              type="number"
              aria-label="Number of occurrences"
              className="w-20"
              min={1}
              max={5000}
              value={value.count}
              onChange={(event) => set({ count: Number(event.target.value) })}
            />
            <span>times</span>
          </>
        ) : null}
      </div>
    </fieldset>
  );
}
