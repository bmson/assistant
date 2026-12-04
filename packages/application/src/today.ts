import { resolveTimeWindow } from '@assistant/core/workflow/read-intent';
import {
  type OccasionToolRow,
  ownerLocalDay,
  type PhoneCalendarSnapshot,
  phoneCalendarCoverage,
  phoneCalendarSnapshotIsFresh,
} from '@assistant/persistence';

export type TodaySourceState = 'complete' | 'partial' | 'unavailable' | 'not_configured';
export type TodaySource<Row> = { state: TodaySourceState; rows: Row[] };

export interface TodayCalendarItem {
  id: string;
  title: string;
  calendar: string;
  start: string;
  end: string;
  allDay: boolean;
}

export function todayWindow(now: Date, timeZone: string) {
  const window = resolveTimeWindow('today', 'calendar', false, { now, timeZone });
  if (!window) throw new Error('Owner day is unavailable');
  return {
    day: ownerLocalDay(timeZone, now),
    timeZone,
    timeMin: window.timeMin,
    timeMax: window.timeMax,
    nextDay: ownerLocalDay(timeZone, new Date(window.timeMax)),
  };
}

type TodayWindow = ReturnType<typeof todayWindow>;

export function todayCalendarItems(rows: TodayCalendarItem[], window: TodayWindow) {
  const start = Date.parse(window.timeMin);
  const end = Date.parse(window.timeMax);
  return rows
    .filter((row) => {
      if (row.allDay) return row.start < window.nextDay && row.end > window.day;
      return Date.parse(row.start) < end && Date.parse(row.end) > start;
    })
    .sort(
      (a, b) =>
        Number(b.allDay) - Number(a.allDay) ||
        (a.allDay ? a.start.localeCompare(b.start) : Date.parse(a.start) - Date.parse(b.start)),
    );
}

export function todayPhoneCalendar(
  snapshot: PhoneCalendarSnapshot,
  window: TodayWindow,
  now: Date,
): TodaySource<TodayCalendarItem> {
  if (!phoneCalendarSnapshotIsFresh(snapshot, now) || snapshot.timeZone !== window.timeZone)
    return { state: 'unavailable', rows: [] };
  const coverage = phoneCalendarCoverage(snapshot, window.timeMin, window.timeMax, now);
  const available = new Set(
    coverage.sources
      ?.filter(({ status }) => status === 'available')
      .map(({ calendarId }) => calendarId),
  );
  if (available.size === 0) return { state: 'unavailable', rows: [] };
  const calendars = new Map(snapshot.calendars.map(({ id, name }) => [id, name]));
  const rows = snapshot.events.flatMap((event) => {
    const calendar = calendars.get(event.calendarId);
    if (calendar === undefined || !available.has(event.calendarId) || event.status === 'cancelled')
      return [];
    return [
      {
        id: JSON.stringify([
          event.calendarId,
          event.eventId,
          event.originalStartTime ?? event.start,
        ]),
        title: event.summary || 'Untitled event',
        calendar,
        allDay: event.allDay,
        start: event.start,
        end: event.end,
      },
    ];
  });
  return {
    state: coverage.complete ? 'complete' : 'partial',
    rows: todayCalendarItems(rows, window),
  };
}

export function todayOccasions(rows: OccasionToolRow[], date: string) {
  const [year, month, day] = date.split('-').map(Number);
  return rows
    .filter(
      (row) =>
        !row.quarantined &&
        (row.ownerConfirmed || row.originTrust === 'owner') &&
        !(row.kind === 'birthday' && row.deceased) &&
        row.month === month &&
        row.day === day &&
        (row.recurrence === 'annual' || (row.recurrence === 'once' && row.year === year)),
    )
    .map(({ id, contactName, kind, label }) => ({ id, contactName, kind, label }));
}
