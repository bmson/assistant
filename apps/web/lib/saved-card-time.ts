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
    return { start: clock.format(first), end: clock.format(last), includesDate: false };
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}
