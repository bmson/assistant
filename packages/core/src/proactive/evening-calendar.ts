import {
  EVENING_LOOK_AHEAD_LABEL,
  type EveningScheduleFence,
  ownerLocalDay,
} from '@assistant/persistence';
import { truncateAtBoundary } from '../owner-text.js';
import type {
  BriefingCalendarEvent,
  BriefingCalendarWindow,
  CalendarEventReader,
} from '../workflow/briefing.js';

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
