import { ownerLocalDay } from '@assistant/persistence';
import type { BriefingCalendarWindow } from '../workflow/briefing.js';
import { calendarCivilBoundary } from '../workflow/calendar-read-window.js';
import { resolveTemporalIntent } from '../workflow/read-intent.js';
import type { PulseMoment } from './pulse.js';

export interface ThanksgivingPackSources {
  holidayCalendarId?: string;
  schoolCalendarIds: readonly string[];
  read(input: {
    agentId: string;
    calendarIds: readonly string[];
    timeMin: Date;
    timeMax: Date;
    query?: string;
  }): Promise<BriefingCalendarWindow>;
}

function addDays(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

const dayFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC',
  month: 'short',
  day: 'numeric',
});

function formatDay(day: string): string {
  return dayFormat.format(new Date(`${day}T00:00:00Z`));
}

export async function thanksgivingPackMoment(
  sources: ThanksgivingPackSources,
  { id: agentId, timezone, locale }: { id: string; timezone: string; locale?: string | null },
  now: Date,
): Promise<PulseMoment | null> {
  const today = ownerLocalDay(timezone, now);
  const year = today.slice(0, 4);
  const schoolIds = [...new Set(sources.schoolCalendarIds)].filter(
    (id) => id !== sources.holidayCalendarId,
  );
  // Earliest Canadian lead through the end of the U.S. Thanksgiving season.
  if (!schoolIds.length || today < `${year}-09-28` || today > `${year}-11-27`) return null;

  const key = `thanksgiving-pack:${year}`;
  const read = (calendarIds: readonly string[], start: string, end: string, query?: string) => {
    const timeMin = calendarCivilBoundary(start, timezone);
    const timeMax = calendarCivilBoundary(end, timezone);
    if (timeMin === undefined || timeMax === undefined) return null;
    return sources.read({
      agentId,
      calendarIds,
      timeMin: new Date(timeMin),
      timeMax: new Date(timeMax),
      query,
    });
  };
  let thanksgivingDates: string[] | undefined;
  if (sources.holidayCalendarId) {
    const holidays = await read(
      [sources.holidayCalendarId],
      `${year}-01-01`,
      `${Number(year) + 1}-01-01`,
      'Thanksgiving',
    );
    if (!holidays?.complete) return null;
    thanksgivingDates = [
      ...new Set(
        holidays.events
          .filter(
            (event) =>
              event.calendarId === sources.holidayCalendarId &&
              event.allDay &&
              event.status !== 'cancelled' &&
              event.status !== 'tentative' &&
              /^thanksgiving(?: day)?$/i.test(event.summary.trim()) &&
              calendarCivilBoundary(event.start, timezone) !== undefined &&
              event.end === addDays(event.start, 1),
          )
          .map((event) => event.start),
      ),
    ];
  }

  const holiday = resolveTemporalIntent(`Thanksgiving ${year}`, 'calendar', false, {
    now,
    timeZone: timezone,
    locale: locale ?? undefined,
    thanksgivingDates,
  });
  if (holiday.kind !== 'resolved') return null;
  const holidayDay = ownerLocalDay(timezone, new Date(holiday.intent.interval.start));
  const weekday = new Date(`${holidayDay}T00:00:00Z`).getUTCDay();
  const weekStart = addDays(holidayDay, -((weekday + 6) % 7));
  const weekEnd = addDays(weekStart, 7);
  if (today < addDays(holidayDay, -10) || today >= weekStart) return null;

  const school = await read(schoolIds, weekStart, weekEnd);
  if (!school?.complete) return null;
  const breaks = school.events.filter(
    (event) =>
      event.calendarId &&
      schoolIds.includes(event.calendarId) &&
      event.allDay &&
      event.status === 'confirmed' &&
      /^(?:fall|autumn|school|thanksgiving)(?: (?:school|holiday))? break$/i.test(
        event.summary.trim(),
      ) &&
      calendarCivilBoundary(event.start, timezone) !== undefined &&
      calendarCivilBoundary(event.end, timezone) !== undefined,
  );
  const outDays = Array.from({ length: 5 }, (_, index) => addDays(weekStart, index)).filter((day) =>
    breaks.some((event) => event.start <= day && event.end > day),
  );
  if (!outDays.length) return null;

  const title = `Thanksgiving-week plan (${year})`;
  const dates = outDays.map(formatDay).join(', ');
  const schedule = `Thanksgiving is ${formatDay(holidayDay)}. School break shown on ${dates}.`;
  const coverage =
    'Check camp and caregiver availability for the school-break days, then note any days that still need coverage.';
  const text = `${schedule} Suggested planning item: ${coverage}`;
  const initialNotes = [
    { title: 'Holiday and school-break dates', details: schedule },
    { title: 'Review school-break coverage', details: coverage },
  ];
  return {
    kind: 'thanksgiving-pack',
    key,
    text,
    priority: 40,
    card: {
      kind: 'proactive-alert',
      id: key,
      category: 'commitment',
      urgencyLabel: 'Planning suggestion',
      title,
      summary: schedule,
      details: [{ label: 'Suggested planning item', value: coverage }],
    },
    suggestion: {
      summary: `Propose ${title}`,
      proposedAction: `Request owner approval to create the situation pack using situations.change with exactly these arguments: ${JSON.stringify(
        { action: 'create', creationKey: key, title, initialNotes },
      )}. These are planning notes only. Do not create reminders, change calendars, contact anyone, or make bookings.`,
      sourceRef: key,
    },
  };
}
