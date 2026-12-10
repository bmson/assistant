import { z } from 'zod';

const explicitInstant = z.iso.datetime({ offset: true });

export function savedCardInstant(value: string): number | undefined {
  // Generated cards can omit seconds or use a compact offset.
  const normalized = value
    .replace(/([+-]\d{2})(\d{2})$/, '$1:$2')
    .replace(/^(.*T\d{2}:\d{2})(Z|[+-]\d{2}:\d{2})$/, '$1:00$2');
  if (!explicitInstant.safeParse(normalized).success) return undefined;
  const instant = Date.parse(normalized);
  return Number.isFinite(instant) ? instant : undefined;
}

export function ownerCardTimeLabel(value: string, timeZone?: string): string | undefined {
  const instant = savedCardInstant(value);
  if (instant === undefined || !timeZone) return undefined;
  try {
    return new Intl.DateTimeFormat('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone,
      timeZoneName: 'shortOffset',
    }).format(instant);
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}
