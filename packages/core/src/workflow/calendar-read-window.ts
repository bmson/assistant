import type { PersonalReadRequest } from './read-intent.js';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ISO_INSTANT = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/i;
const boundaryFormatters = new Map<string, Intl.DateTimeFormat>();
const offsetFormatters = new Map<string, Intl.DateTimeFormat>();
const MAX_ZONE_FORMATTERS = 16;
const field = (event: Record<string, unknown>, key: string) =>
  typeof event[key] === 'string' ? (event[key] as string) : '';

/** Parse only a complete ISO instant; Date.parse alone accepts host-local values and normalizes invalid fields. */
export function calendarSourceInstant(value: string): number | undefined {
  const match = ISO_INSTANT.exec(value);
  if (!match) return undefined;
  const [, date, hour, minute, second, , offset] = match;
  if (!date || !hour || !minute || !second || !offset) return undefined;
  const dateValue = Date.parse(`${date}T00:00:00.000Z`);
  if (
    !Number.isFinite(dateValue) ||
    new Date(dateValue).toISOString().slice(0, 10) !== date ||
    Number(hour) > 23 ||
    Number(minute) > 59 ||
    Number(second) > 59
  )
    return undefined;
  if (offset.toUpperCase() !== 'Z') {
    const offsetHours = Number(offset.slice(1, 3));
    const offsetMinutes = Number(offset.slice(4, 6));
    if (offsetHours > 23 || offsetMinutes > 59) return undefined;
  }
  const instant = Date.parse(value);
  return Number.isFinite(instant) ? instant : undefined;
}

/** Append endpoint offsets only when the clocks move during a timed range. */
export function calendarClockRangeSuffixes(
  start: number | undefined,
  end: number | undefined,
  timeZone?: string,
): [string, string] {
  if (!timeZone || start === undefined || end === undefined || end <= start) return ['', ''];
  try {
    let formatter = offsetFormatters.get(timeZone);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'shortOffset' });
      if (offsetFormatters.size >= MAX_ZONE_FORMATTERS) {
        const oldest = offsetFormatters.keys().next().value;
        if (oldest !== undefined) offsetFormatters.delete(oldest);
      }
      offsetFormatters.set(timeZone, formatter);
    }
    const offsetAt = (instant: number) =>
      formatter.formatToParts(instant).find((part) => part.type === 'timeZoneName')?.value;
    const from = offsetAt(start);
    const through = offsetAt(end);
    return from && through && from !== through ? [` ${from}`, ` ${through}`] : ['', ''];
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return ['', ''];
  }
}

/** Date-only values are civil source dates, never UTC midnight instants. */
export function calendarCivilBoundary(day: string, timeZone: string): number | undefined {
  return calendarCivilTime(day, '00:00', timeZone);
}

/** Resolve date and clock from the source timezone, rejecting nonexistent wall times. */
export function calendarCivilTime(
  day: string,
  clock: string,
  timeZone: string,
): number | undefined {
  if (!DATE_ONLY.test(day) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(clock)) return undefined;
  const target = Date.parse(`${day}T${clock}:00Z`);
  if (!Number.isFinite(target) || new Date(target).toISOString().slice(0, 10) !== day)
    return undefined;
  let candidate = target;
  try {
    let formatter = boundaryFormatters.get(timeZone);
    if (formatter) {
      boundaryFormatters.delete(timeZone);
      boundaryFormatters.set(timeZone, formatter);
    } else {
      formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      });
      if (boundaryFormatters.size >= MAX_ZONE_FORMATTERS) {
        const oldest = boundaryFormatters.keys().next().value;
        if (oldest !== undefined) boundaryFormatters.delete(oldest);
      }
      boundaryFormatters.set(timeZone, formatter);
    }
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const parts = formatter.formatToParts(new Date(candidate));
      const part = (type: string) => Number(parts.find((item) => item.type === type)?.value);
      const correction =
        target -
        Date.UTC(
          part('year'),
          part('month') - 1,
          part('day'),
          part('hour'),
          part('minute'),
          part('second'),
        );
      if (correction === 0) return candidate;
      candidate += correction;
    }
  } catch {
    /* Invalid source zone does not establish an instant. */
  }
  return undefined;
}

export function calendarSourceInterval(
  event: Record<string, unknown>,
): { start: number; end: number } | undefined {
  const start = field(event, 'start');
  const end = field(event, 'end');
  const startDateOnly = DATE_ONLY.test(start);
  const endDateOnly = DATE_ONLY.test(end);
  const zone = field(event, 'calendarTimeZone');
  if (startDateOnly || endDateOnly) {
    if (!startDateOnly || !endDateOnly || !zone) return undefined;
  }
  const from = startDateOnly ? calendarCivilBoundary(start, zone) : calendarSourceInstant(start);
  const to = endDateOnly ? calendarCivilBoundary(end, zone) : calendarSourceInstant(end);
  return from !== undefined &&
    to !== undefined &&
    Number.isFinite(from) &&
    Number.isFinite(to) &&
    to > from
    ? { start: from, end: to }
    : undefined;
}

export type CalendarWindowMembership = 'confirmed' | 'source-date-only' | 'outside';

/** Missing calendar-zone metadata cannot turn a floating date into the prior local day. */
export function calendarWindowMembership(
  event: Record<string, unknown>,
  request?: PersonalReadRequest | null,
): CalendarWindowMembership {
  const start = field(event, 'start');
  const end = field(event, 'end');
  const dateOnly = DATE_ONLY.test(start) && DATE_ONLY.test(end);
  const interval = calendarSourceInterval(event);
  if (!interval && (!dateOnly || request?.timeWindow)) return 'source-date-only';
  if (!request?.timeWindow) return 'confirmed';
  const from = Date.parse(request.timeWindow.timeMin);
  const to = Date.parse(request.timeWindow.timeMax);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return 'source-date-only';
  if (!interval) return 'source-date-only';
  return interval.start < to && interval.end > from ? 'confirmed' : 'outside';
}

export function calendarSourceDateLabel(event: Record<string, unknown>): string {
  const start = field(event, 'start');
  if (!DATE_ONLY.test(start)) return '';
  const end = field(event, 'end');
  const endInstant = DATE_ONLY.test(end) ? Date.parse(`${end}T12:00:00Z`) : NaN;
  const inclusive = Number.isFinite(endInstant)
    ? new Date(endInstant - 86_400_000).toISOString().slice(0, 10)
    : '';
  const range = inclusive && inclusive > start ? `${start}–${inclusive}` : start;
  const zone = field(event, 'calendarTimeZone');
  return `source date ${range}${zone ? ` (${zone})` : '; calendar time zone unavailable'}`;
}
