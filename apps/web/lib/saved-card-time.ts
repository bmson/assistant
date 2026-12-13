import { z } from 'zod';

const explicitInstant = z.iso.datetime({ offset: true });
const calendarDate = z.iso.date();

export function savedCardInstant(value: string): number | undefined {
  // Generated cards can omit seconds or use a compact offset.
  const normalized = value
    .replace(/([+-]\d{2})(\d{2})$/, '$1:$2')
    .replace(/^(.*T\d{2}:\d{2})(Z|[+-]\d{2}:\d{2})$/, '$1:00$2');
  if (!explicitInstant.safeParse(normalized).success) return undefined;
  const instant = Date.parse(normalized);
  return Number.isFinite(instant) ? instant : undefined;
}

function ownerTimeFormatter(
  timeZone: string,
  locales: Intl.LocalesArgument = 'en-US',
): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(locales, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone,
    timeZoneName: 'shortOffset',
  });
}

export function ownerCardTimeLabel(
  value: string,
  timeZone?: string,
  locales?: Intl.LocalesArgument,
): string | undefined {
  const instant = savedCardInstant(value);
  if (instant === undefined || !timeZone) return undefined;
  try {
    return ownerTimeFormatter(timeZone, locales).format(instant);
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

/** A stored clock is not display text when its instant or owner zone is unavailable. */
export function savedCardFactLabel(value: string, timeZone: string, cardTimeZone?: string): string {
  const text = value.trim();
  return /^(?:\d{4}-\d{2}-\d{2}[Tt ]\d{2}:|\d{1,2}(?::\d{2}(?::\d{2})?)?\s*(?:[ap]m\s*)?(?:UTC|GMT)(?:[+-][\d:]+)?$)/iu.test(
    text,
  )
    ? (ownerCardTimeLabel(text, cardTimeZone) ??
        ownerCardTimeLabel(text, timeZone) ??
        'Time unavailable')
    : value;
}

export function savedSnoozeTimeLabel(
  value: string | null | undefined,
  timeZone?: string,
): string | undefined {
  // The receipt is populated by a client read and keeps the reader's locale.
  return value ? ownerCardTimeLabel(value, timeZone, []) : undefined;
}

export function savedCardTemporalLabel(
  value: string,
  ownerTimeZone?: string,
  cardTimeZone?: string,
): string | undefined {
  if (calendarDate.safeParse(value).success) {
    return new Intl.DateTimeFormat('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(new Date(value));
  }
  return ownerCardTimeLabel(value, cardTimeZone) ?? ownerCardTimeLabel(value, ownerTimeZone);
}

export function savedCardRangeLabels(
  start: string,
  end: string,
  timeZone: string,
  options?: { disambiguateRepeatedHour: boolean },
): { start: string; end: string; includesDate: boolean } | undefined {
  const first = savedCardInstant(start);
  const last = savedCardInstant(end);
  if (first === undefined || last === undefined || !timeZone) return undefined;
  try {
    const dayAndOffset = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      timeZoneName: 'shortOffset',
    });
    if (dayAndOffset.format(first) !== dayAndOffset.format(last)) {
      const dated = ownerTimeFormatter(timeZone);
      return { start: dated.format(first), end: dated.format(last), includesDate: true };
    }
    const clock = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: 'numeric',
      minute: '2-digit',
    });
    if (options?.disambiguateRepeatedHour) {
      const offsets = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' });
      function offset(at: number): number {
        const name = offsets.formatToParts(at).find(({ type }) => type === 'timeZoneName')?.value;
        const parts = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(name ?? '');
        if (!parts) return 0;
        const seconds = Number(parts[2]) * 3_600 + Number(parts[3]) * 60 + Number(parts[4] ?? 0);
        return (parts[1] === '-' ? -seconds : seconds) * 1_000;
      }
      function repeated(at: number): boolean {
        const current = offset(at);
        // A second instant with the alternate offset has the same civil clock.
        return [-86_400_000, 86_400_000].some((day) => {
          const alternate = offset(at + day);
          return alternate !== current && offset(at + current - alternate) === alternate;
        });
      }
      if (repeated(first) || repeated(last)) {
        const zoned = new Intl.DateTimeFormat('en-US', {
          timeZone,
          hour: 'numeric',
          minute: '2-digit',
          timeZoneName: 'shortOffset',
        });
        return { start: zoned.format(first), end: zoned.format(last), includesDate: false };
      }
    }
    return { start: clock.format(first), end: clock.format(last), includesDate: false };
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

export function savedAgendaClock(
  item: { day: string; time: string; start: string; end: string },
  ownerZone: string,
  cardZone: string,
): string {
  if (item.day === 'All day' || item.time === 'All day') return item.time || 'All day';
  if (item.day === 'Time unavailable') return item.day;

  const start = savedCardInstant(item.start);
  if (start === undefined) {
    return item.time && !/\b(?:UTC|GMT)\b/i.test(item.time) ? item.time : 'Time unavailable';
  }

  const end = savedCardInstant(item.end);
  const hasRange = end !== undefined && end >= start;
  const endInstant = hasRange ? item.end : item.start;
  const options = { disambiguateRepeatedHour: true };
  const range =
    savedCardRangeLabels(item.start, endInstant, cardZone, options) ??
    savedCardRangeLabels(item.start, endInstant, ownerZone, options);
  if (!range) return 'Time unavailable';
  return hasRange ? `${range.start} – ${range.end}` : range.start;
}
