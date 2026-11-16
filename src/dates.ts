/**
 * The few local-date steps the calendar views need, on plain `Date`s in the
 * browser's zone. Weeks start on Monday.
 */

export const DAY = 86_400_000;

export function startOfDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

export function addDays(date: Date, days: number) {
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate() + days,
    date.getHours(),
    date.getMinutes()
  );
}

export function addMonths(date: Date, months: number) {
  return new Date(date.getFullYear(), date.getMonth() + months, 1);
}

export function startOfWeek(date: Date) {
  return addDays(startOfDay(date), -((date.getDay() + 6) % 7));
}

export function startOfMonth(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), 1);
}

export function isSameDay(a: Date, b: Date) {
  return startOfDay(a).getTime() === startOfDay(b).getTime();
}

export function atHour(day: Date, hour: number) {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour);
}

const formats = {
  monthYear: { month: "long", year: "numeric" },
  weekday: { weekday: "short" },
  dayMonth: { month: "short", day: "numeric" },
  dayMonthYear: { month: "short", day: "numeric", year: "numeric" },
  weekdayDayMonth: { weekday: "short", month: "short", day: "numeric" },
  full: { dateStyle: "full" },
  time: { hour: "numeric", minute: "2-digit" },
  dateTime: { dateStyle: "medium", timeStyle: "short" },
} satisfies Record<string, Intl.DateTimeFormatOptions>;

const formatters = new Map(
  Object.entries(formats).map(([key, options]) => [
    key,
    new Intl.DateTimeFormat(undefined, options),
  ])
);

export function formatDate(value: Date | number, style: keyof typeof formats) {
  return formatters.get(style)?.format(value) ?? String(value);
}
