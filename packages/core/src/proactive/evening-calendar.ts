import {
  calendarOccurrenceKey,
  EVENING_LOOK_AHEAD_LABEL,
  type EveningScheduleFence,
  nextCivilDay,
  ownerLocalDay,
} from '@assistant/persistence';
import { ownerDateTime, truncateAtBoundary } from '../owner-text.js';
import {
  type BriefingCalendarEvent,
  type BriefingCalendarReader,
  type BriefingCalendarWindow,
  type CalendarEventReader,
  findConflicts,
} from '../workflow/briefing.js';
import { calendarCivilBoundary, calendarSourceInterval } from '../workflow/calendar-read-window.js';
import type { CareCoverageGrants, CareWeekPlan, CareWeekRequest } from './care-coverage.js';
import { eveningSchoolWeeks } from './evening-care.js';

export type EveningSchoolCalendarReader = (window: {
  agentId: string;
  timeMin: Date;
  timeMax: Date;
}) => Promise<BriefingCalendarWindow | null>;

export type EveningSchoolWeekReader = (request: CareWeekRequest) => Promise<{
  plan: CareWeekPlan | null;
  grants: CareCoverageGrants | null;
}>;

/** A standing no-school entry is only actionable for an otherwise scheduled school day. */
export async function eveningSchoolClosureCard(
  read: EveningSchoolCalendarReader,
  readWeek: EveningSchoolWeekReader,
  { tomorrow, timeZone }: EveningScheduleFence,
  agentId: string,
) {
  const start = calendarCivilBoundary(tomorrow, timeZone);
  const end = calendarCivilBoundary(nextCivilDay(tomorrow), timeZone);
  if (start === undefined || end === undefined || end <= start) return null;
  const window = { agentId, timeMin: new Date(start), timeMax: new Date(end) };
  const earliest = start;
  const latest = end;
  const weeks = eveningSchoolWeeks(tomorrow);
  async function scheduledDays() {
    const now = new Date();
    const rows = await Promise.all(
      weeks.map((weekStart) =>
        readWeek({ ownerId: agentId, weekStart, timeZone, now }).catch(() => null),
      ),
    );
    return rows.flatMap((row) => {
      if (!row?.plan?.revision || !row.grants?.revision || row.plan.expiresAt <= now) return [];
      const { plan, grants } = row;
      return plan.children.flatMap((child) => {
        const school = child.school;
        if (
          !school?.startsWith('google:') ||
          !child.schoolRevision ||
          grants.sources[school] !== 'school'
        )
          return [];
        return Object.entries(child.days).flatMap(([date, care]) => {
          if (care === 'exempt' || child.nonSchoolDays?.includes(date)) return [];
          const interval = calendarSourceInterval(care);
          if (!interval || interval.start >= latest || interval.end <= earliest) return [];
          return [
            {
              calendarId: school.slice('google:'.length),
              date,
              witness: JSON.stringify([
                plan.revision,
                grants.revision,
                child.id,
                child.schoolRevision,
                care,
              ]),
            },
          ];
        });
      });
    });
  }

  const initialDays = await scheduledDays();
  if (!initialDays.length) return null;
  const closures = (result: BriefingCalendarWindow | null, days: typeof initialDays) => {
    const found = new Map<
      string,
      { facts: string; identity: string; calendar: string; date: string }
    >();
    if (!result?.complete) return found;
    const counts = new Map<string, number>();
    for (const event of result.events) {
      if (!event.calendarId || !event.eventId) continue;
      const identity = calendarOccurrenceKey(event);
      if (!identity) continue;
      counts.set(identity, (counts.get(identity) ?? 0) + 1);
      const summary = event.summary.trim().replace(/\s+/g, ' ').toLowerCase();
      if (
        event.status !== 'confirmed' ||
        !event.allDay ||
        !/^(?:no school|school closed|school closure)[.!]?$/.test(summary) ||
        calendarCivilBoundary(event.start, timeZone) === undefined ||
        calendarCivilBoundary(event.end, timeZone) === undefined
      )
        continue;
      for (const day of days) {
        if (day.calendarId !== event.calendarId || event.start > day.date || day.date >= event.end)
          continue;
        found.set(JSON.stringify([identity, day.date, day.witness]), {
          facts: JSON.stringify([event.start, event.end, summary]),
          identity,
          calendar: truncateAtBoundary(event.calendar, 120),
          date: day.date,
        });
      }
    }
    for (const [key, entry] of found) {
      if (counts.get(entry.identity) !== 1) found.delete(key);
    }
    return found;
  };
  const initial = closures(await read(window), initialDays);
  if (!initial.size) return null;
  const refreshed = await read(window);
  const latestDays = await scheduledDays();
  const current = closures(refreshed, latestDays);
  const checked = [...current].filter(
    ([identity, entry]) => initial.get(identity)?.facts === entry.facts,
  );
  if (!checked.length) return null;
  const dates = [...new Set(checked.map(([, entry]) => entry.date))].sort();
  const calendars = [...new Set(checked.map(([, entry]) => entry.calendar).filter(Boolean))].sort();
  return {
    extraParts: [
      {
        type: 'data-card',
        data: {
          kind: 'proactive-alert',
          id: `evening-school-closure:${tomorrow}`,
          category: 'event',
          urgencyLabel: 'Tomorrow',
          title: 'School closure on a selected calendar',
          summary: 'Check pickup or care arrangements for the day.',
          details: [
            { label: 'Date', value: dates.map((date) => displayDate(date, timeZone)).join(', ') },
            ...(calendars.length
              ? [
                  {
                    label: 'School calendars',
                    value: truncateAtBoundary(calendars.join(', '), 240),
                  },
                ]
              : []),
          ],
        },
      },
    ],
  };
}

export interface EveningCalendarReader {
  list(input: {
    agentId: string;
    updatedSince: Date;
    signal: AbortSignal;
  }): Promise<BriefingCalendarWindow>;
  current(
    input: Parameters<CalendarEventReader>[0] & { agentId: string },
  ): ReturnType<CalendarEventReader>;
}

function occurrenceDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const civilDate = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(civilDate)) return undefined;
  const civilInstant = new Date(civilDate);
  if (!Number.isFinite(+civilInstant) || civilInstant.toISOString().slice(0, 10) !== civilDate)
    return undefined;
  if (value === civilDate) return civilDate;
  if (!/^T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value.slice(10)))
    return undefined;
  const instant = new Date(value);
  return Number.isFinite(+instant) ? instant.toISOString() : undefined;
}

function localDate(value: string, timeZone: string): string {
  return value.length === 10 ? value : ownerLocalDay(timeZone, new Date(value));
}

function displayDate(value: string, timeZone: string): string {
  const civil = value.length === 10;
  const instant = new Date(value);
  const label = new Intl.DateTimeFormat('en-US', {
    timeZone: civil ? 'UTC' : timeZone,
    dateStyle: 'full',
    ...(civil ? {} : { timeStyle: 'short' }),
  }).format(instant);
  if (civil) return label;
  const zone = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'short' })
    .formatToParts(instant)
    .find(({ type }) => type === 'timeZoneName')?.value;
  return zone ? `${label} ${zone}` : label;
}

function calendarChange(event: BriefingCalendarEvent, fence: EveningScheduleFence, now: Date) {
  const { calendarId, eventId, recurringEventId } = event;
  if (!calendarId || calendarId.startsWith('iphone:') || !eventId || !recurringEventId) return null;
  const original = occurrenceDate(event.originalStartTime);
  if (!original) return null;
  const originalDay = localDate(original, fence.timeZone);
  const cancelled = event.status === 'cancelled';
  const replacement = cancelled ? undefined : occurrenceDate(event.start);
  if (cancelled) {
    if (originalDay !== fence.tomorrow) return null;
  } else {
    const end = occurrenceDate(event.end);
    if (
      event.status !== 'confirmed' ||
      !replacement ||
      replacement === original ||
      !end ||
      end.length !== replacement.length ||
      end <= replacement
    )
      return null;
    const replacementDay = localDate(replacement, fence.timeZone);
    if (
      (replacement.length === 10
        ? replacementDay < ownerLocalDay(fence.timeZone, now)
        : +new Date(replacement) < +now) ||
      (originalDay !== fence.tomorrow && replacementDay !== fence.tomorrow)
    )
      return null;
  }
  return { calendarId, eventId, recurringEventId, original, replacement, cancelled };
}

export async function eveningCalendarCard(
  reader: EveningCalendarReader,
  fence: EveningScheduleFence,
  now: Date,
  agentId: string,
) {
  const signal = AbortSignal.timeout(12_000);
  const window = await reader
    .list({
      agentId,
      updatedSince: new Date(now.getTime() - 30 * 86_400_000),
      signal,
    })
    .catch(() => null);
  if (!window?.complete || signal.aborted) return null;

  const candidates = window.events
    .flatMap((event) => {
      const change = calendarChange(event, fence, now);
      return change ? [change] : [];
    })
    .sort((a, b) => a.original.localeCompare(b.original) || a.eventId.localeCompare(b.eventId));

  for (const candidate of candidates.slice(0, 8)) {
    if (signal.aborted) break;
    const event = await reader
      .current({
        agentId,
        calendarId: candidate.calendarId,
        eventId: candidate.eventId,
        signal,
      })
      .catch(() => null);
    const current = event && calendarChange(event, fence, new Date());
    if (
      signal.aborted ||
      !event ||
      !current ||
      JSON.stringify(current) !== JSON.stringify(candidate)
    )
      continue;
    const title = truncateAtBoundary(event.summary, 180) || 'Recurring calendar event';
    return {
      text: EVENING_LOOK_AHEAD_LABEL,
      extraParts: [
        {
          type: 'data-card',
          data: {
            kind: 'proactive-alert',
            id: `evening-calendar:${fence.tomorrow}`,
            category: 'event',
            urgencyLabel: current.cancelled ? 'Cancelled' : 'Moved',
            title,
            details: [
              { label: 'Originally', value: displayDate(current.original, fence.timeZone) },
              ...(current.replacement
                ? [{ label: 'Now', value: displayDate(current.replacement, fence.timeZone) }]
                : []),
            ],
          },
        },
      ],
    };
  }
  return null;
}

/** An overlap requires two distinct, explicitly busy and confirmed commitments. */
export async function eveningConflictCards(
  read: BriefingCalendarReader,
  { tomorrow, timeZone }: EveningScheduleFence,
  agentId: string,
) {
  const start = calendarCivilBoundary(tomorrow, timeZone);
  const end = calendarCivilBoundary(nextCivilDay(tomorrow), timeZone);
  if (start === undefined || end === undefined || end <= start) return [];
  const window = { agentId, timeMin: new Date(start), timeMax: new Date(end) };
  const conflicts = (result: BriefingCalendarWindow) => {
    if (!result.complete) return [];
    const events = result.events.filter(
      (event) =>
        event.calendarId &&
        !event.calendarId.startsWith('iphone:') &&
        event.eventId &&
        event.status === 'confirmed' &&
        event.blocksTime === true &&
        /(?:Z|[+-]\d{2}:\d{2})$/i.test(event.start) &&
        /(?:Z|[+-]\d{2}:\d{2})$/i.test(event.end),
    );
    return findConflicts(events, timeZone).flatMap((conflict) => {
      if (
        conflict.classification !== 'personal_commitment_conflict' ||
        conflict.a.length !== 1 ||
        conflict.b.length !== 1 ||
        Date.parse(conflict.overlapStart) >= end ||
        Date.parse(conflict.overlapEnd) <= start
      )
        return [];
      const sides = [...conflict.a, ...conflict.b].map((event) =>
        JSON.stringify([calendarOccurrenceKey(event), event.start, event.end]),
      );
      return [
        {
          key: sides.sort().join(':'),
          start: conflict.overlapStart,
          end: conflict.overlapEnd,
        },
      ];
    });
  };
  const first = conflicts(await read(window));
  if (!first.length) return [];
  const expected = new Set(first.map(({ key }) => key));
  const verified = conflicts(await read(window)).filter(({ key }) => expected.has(key));
  if (!verified.length) return [];
  return [
    {
      type: 'data-card',
      data: {
        kind: 'proactive-alert',
        id: `evening-calendar-conflict:${tomorrow}`,
        category: 'event',
        urgencyLabel: 'Tomorrow',
        title: 'Confirmed calendar commitments overlap',
        summary: 'Check which commitment you can attend.',
        details: verified.slice(0, 4).map(({ start, end }) => ({
          label: 'Overlap',
          value: `${ownerDateTime(start, timeZone)} to ${ownerDateTime(end, timeZone)}`,
        })),
      },
    },
  ];
}
