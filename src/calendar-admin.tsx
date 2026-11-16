import {
  AdminListEmpty,
  adminListClass,
  Button,
  Input,
  responseJson,
  Skeleton,
  useConfirm,
} from "@open-workspace/core/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarDays, Check, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { calendarApi, calendarKeys } from "./api";

const adminRoutes = calendarApi.api.admin.calendars;

type Person = { userId: string; name: string; handle: string | null };

/**
 * Administration → Calendars: everyone's booking page address, and erasing
 * a person's calendar data. Core lists it for members with "Manage
 * calendars"; the routes check it again.
 */
export function CalendarAdmin() {
  const list = useQuery({
    queryKey: calendarKeys.admin,
    queryFn: async () => responseJson(await adminRoutes.$get()),
  });

  if (list.isPending) return <Skeleton className="h-40 rounded-xl" />;

  if (list.isError) {
    return <p className="text-destructive text-sm">{list.error.message}</p>;
  }

  if (!list.data.people.length) {
    return (
      <div className={adminListClass}>
        <AdminListEmpty Icon={CalendarDays} title="Nobody yet">
          People's booking pages are listed here.
        </AdminListEmpty>
      </div>
    );
  }

  return (
    <ul className={adminListClass} aria-label="Booking pages">
      {list.data.people.map((person) => (
        <PersonRow
          key={person.userId}
          person={person}
          calendars={person.calendars}
          status={person.status}
          baseUrl={list.data.baseUrl}
        />
      ))}
    </ul>
  );
}

function PersonRow({
  person,
  calendars,
  status,
  baseUrl,
}: {
  person: Person;
  calendars: number;
  status: string;
  baseUrl: string;
}) {
  const client = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const [handle, setHandle] = useState(person.handle ?? "");

  const refresh = () =>
    client.invalidateQueries({ queryKey: calendarKeys.admin });

  const save = useMutation({
    mutationFn: async () =>
      responseJson(
        await adminRoutes[":userId"].handle.$put({
          param: { userId: person.userId },
          json: { handle },
        })
      ),
    onSuccess: async () => {
      toast.success(`${person.name}'s booking page is now ${baseUrl}${handle}`);
      await refresh();
    },
    onError: (error) => toast.error(error.message),
  });

  const erase = useMutation({
    mutationFn: async () =>
      responseJson(
        await adminRoutes[":userId"].$delete({
          param: { userId: person.userId },
        })
      ),
    onSuccess: async () => {
      toast.success(`${person.name}'s calendar data is deleted`);
      setHandle("");
      await refresh();
    },
    onError: (error) => toast.error(error.message),
  });

  return (
    <li className="flex flex-wrap items-center gap-3 px-5 py-3.5">
      <div className="min-w-40 flex-1">
        <p className="truncate text-sm font-medium">{person.name}</p>
        <p className="text-muted-foreground truncate text-xs">
          {calendars === 1 ? "1 calendar" : `${calendars} calendars`}
          {status === "active" ? "" : ` · ${status}`}
        </p>
      </div>
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        <span className="text-muted-foreground hidden text-xs sm:inline">
          /book/
        </span>
        <Input
          aria-label={`${person.name}'s booking page address`}
          className="w-44"
          placeholder="not set up"
          pattern="[a-z0-9][a-z0-9\-]{1,38}[a-z0-9]"
          value={handle}
          onChange={(event) => setHandle(event.target.value.toLowerCase())}
        />
        <Button
          type="submit"
          variant="outline"
          size="icon-sm"
          aria-label={`Save ${person.name}'s address`}
          disabled={!handle || handle === person.handle || save.isPending}
        >
          <Check />
        </Button>
      </form>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={`Delete ${person.name}'s calendar data`}
        className="text-muted-foreground hover:text-destructive"
        disabled={erase.isPending}
        onClick={async () => {
          const confirmed = await confirm({
            title: `Delete ${person.name}'s calendar data?`,
            description:
              "Their calendars, events, booking types, bookings and booking page address are deleted for good. Their feed URLs and booking page stop working.",
            action: "Delete everything",
            destructive: true,
          });

          if (confirmed) erase.mutate();
        }}
      >
        <Trash2 />
      </Button>
      {dialog}
    </li>
  );
}
