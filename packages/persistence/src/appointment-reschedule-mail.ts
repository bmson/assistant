import { resolveBookingLocalDateTime } from './email-booking.js';

const zones = new Map([
  ['pacific', 'America/Los_Angeles'],
  ['pt', 'America/Los_Angeles'],
  ['mountain', 'America/Denver'],
  ['mt', 'America/Denver'],
  ['central', 'America/Chicago'],
  ['ct', 'America/Chicago'],
  ['eastern', 'America/New_York'],
  ['et', 'America/New_York'],
  ['utc', 'UTC'],
]);
const months =
  'january february march april may june july august september october november december'.split(
    ' ',
  );
const weekdays = 'sunday monday tuesday wednesday thursday friday saturday'.split(' ');

function readTime(value: string, zone: string, receivedAt: Date): Date | null {
  const match =
    /^(?:(\w+),? )?(\w+) (\d{1,2})(?:,? (\d{4}))? at (\d{1,2})(?::([0-5]\d))? ([ap])\.?m\.?$/i.exec(
      value,
    );
  if (!match?.[2]) return null;
  const month = months.indexOf(match[2].toLowerCase());
  const day = Number(match[3]);
  const hour = Number(match[5]);
  const minute = Number(match[6] ?? 0);
  if (month < 0 || day < 1 || day > 31 || hour < 1 || hour > 12) return null;
  const localYear = Number(
    new Intl.DateTimeFormat('en', { timeZone: zone, year: 'numeric' }).format(receivedAt),
  );
  const years = match[4] ? [Number(match[4])] : [localYear, localYear + 1];
  for (const year of years) {
    const wall = new Date(
      Date.UTC(year, month, day, (hour % 12) + (match[7]?.toLowerCase() === 'p' ? 12 : 0), minute),
    );
    if (wall.getUTCFullYear() !== year || wall.getUTCMonth() !== month || wall.getUTCDate() !== day)
      return null;
    // Choose the first future civil occurrence before checking the weekday.
    // A mismatching weekday must never make us silently move the booking by a year.
    const localTime = wall.toISOString().slice(0, 19);
    const instant = resolveBookingLocalDateTime(localTime, zone);
    if (!instant) return null;
    const at = new Date(instant);
    if (!match[4] && at <= receivedAt && year === localYear) continue;
    if (match[1] && weekdays[wall.getUTCDay()] !== match[1].toLowerCase()) return null;
    return at;
  }
  return null;
}

/** Read one completed change with its original time, replacement, zone and printed reference. */
export function appointmentRescheduleMail(body: string, receivedAt: Date) {
  const notice = body.replace(/\s+/gu, ' ').trim();
  const [change, ...metadata] = notice.split(
    /\. (?=(?:Both times|Time zone|(?:Your )?Booking reference)\b)/iu,
  );
  if (!change || metadata.length !== 2) return null;

  const zonePattern = /^(?:Both times are (?:in )?|Time zone: )(\w+)(?: Time)?\.?$/iu;
  const referencePattern =
    /^(?:Your booking reference is |Booking reference: )([A-Z0-9][A-Z0-9-]{2,39})\.?$/iu;
  const zoneText = metadata.map((field) => zonePattern.exec(field)?.[1]).find(Boolean);
  const reference = metadata.map((field) => referencePattern.exec(field)?.[1]).find(Boolean);
  const zone = zoneText && zones.get(zoneText.toLowerCase());
  if (!zone || !reference) return null;

  const moved =
    /^(?:We(?:['’]ve| have)? (?:moved|rescheduled) your appointment|Your appointment (?:has been|was) (?:moved|rescheduled)) from (.+?) to (.+)$/iu.exec(
      change,
    );
  const instead = /^Your appointment is now on (.+?) instead of (.+)$/iu.exec(change);
  const oldTime = moved?.[1] ?? instead?.[2];
  const newTime = moved?.[2] ?? instead?.[1];
  if (!oldTime || !newTime) return null;

  const previous = readTime(oldTime, zone, receivedAt);
  const next = readTime(newTime, zone, receivedAt);
  if (!previous || !next || next <= receivedAt || previous.getTime() === next.getTime())
    return null;
  return { previous, next, reference };
}
