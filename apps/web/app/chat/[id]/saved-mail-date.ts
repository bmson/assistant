const CIVIL_DAY = /^\d{4}-\d{2}-\d{2}$/;
const ISO_INSTANT =
  /^(\d{4}-\d{2}-\d{2})T((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?)(Z|[+-]\d{2}(?::?\d{2})?)$/i;
const RFC_DATE =
  /^(?:[a-z]{3},\s*)?(\d{1,2})\s+([a-z]{3})\s+(\d{4}|\d{2})\s+((?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)\s+((?:GMT)?[+-]\d{2}:?\d{2}|[a-z]{2,3})$/i;
const RFC_MONTHS = [
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec',
];
const RFC_ZONES = new Map([
  ['UT', 'Z'],
  ['UTC', 'Z'],
  ['GMT', 'Z'],
  ['EST', '-05:00'],
  ['EDT', '-04:00'],
  ['CST', '-06:00'],
  ['CDT', '-05:00'],
  ['MST', '-07:00'],
  ['MDT', '-06:00'],
  ['PST', '-08:00'],
  ['PDT', '-07:00'],
]);

function civilDay(value: string): Date | undefined {
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value) return date;
}

function explicitOffset(value: string): string | undefined {
  const zone = value.toUpperCase();
  if (zone === 'Z') return zone;
  const match = /^([+-])(\d{2})(?::?(\d{2}))?$/.exec(zone.replace(/^GMT(?=[+-])/, ''));
  if (!match) return RFC_ZONES.get(zone);
  const [, sign, hours, minutes = '00'] = match;
  if (Number(hours) <= 23 && Number(minutes) <= 59) return `${sign}${hours}:${minutes}`;
}

function dateAtOffset(day: string, clock: string, zone: string): Date | undefined {
  const offset = explicitOffset(zone);
  if (!offset || !civilDay(day)) return undefined;
  const instant = new Date(`${day}T${clock}${offset}`);
  return Number.isFinite(instant.valueOf()) ? instant : undefined;
}

function mailInstant(value: string): Date | undefined {
  const [, isoDay, isoClock, isoZone] = ISO_INSTANT.exec(value) ?? [];
  if (isoDay && isoClock && isoZone) return dateAtOffset(isoDay, isoClock, isoZone);

  const [, day, month, year, clock, zone] =
    RFC_DATE.exec(value.replace(/\([^()]*\)$/u, '').trimEnd()) ?? [];
  if (!day || !month || !year || !clock || !zone) return undefined;
  const monthNumber = RFC_MONTHS.indexOf(month.toLowerCase()) + 1;
  if (!monthNumber) return undefined;
  const fullYear = year.length === 2 ? (Number(year) < 50 ? `20${year}` : `19${year}`) : year;
  const isoDate = `${fullYear}-${String(monthNumber).padStart(2, '0')}-${day.padStart(2, '0')}`;
  const isoClockText = clock.length <= 5 ? `${clock.padStart(5, '0')}:00` : clock.padStart(8, '0');
  return dateAtOffset(isoDate, isoClockText, zone);
}

/** Date-only headers preserve their calendar day. Timed headers need an explicit source offset. */
export function savedMailDateLabel(value: string, timeZone: string): string | undefined {
  if (CIVIL_DAY.test(value)) {
    const day = civilDay(value);
    return day
      ? new Intl.DateTimeFormat('en-US', {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
          timeZone: 'UTC',
        }).format(day)
      : undefined;
  }
  const instant = mailInstant(value);
  if (!instant || !timeZone) return undefined;
  try {
    // A numeric owner-zone offset distinguishes both occurrences of a repeated hour.
    return new Intl.DateTimeFormat('en-US', {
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
