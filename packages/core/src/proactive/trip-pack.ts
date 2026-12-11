import {
  emailBookingKey,
  ownerLocalDay,
  type PulseTripBooking,
  tripPackMomentKey,
} from '@assistant/persistence';
import { ownerDateTime } from '../owner-text.js';
import { calendarSourceInstant } from '../workflow/calendar-read-window.js';
import type { PulseMoment } from './pulse.js';

const DAY_MS = 86_400_000;

export function tripPackMoment(
  booking: PulseTripBooking,
  agentId: string,
  timeZone: string,
  now: Date,
): PulseMoment | null {
  if (
    !booking.sourceAuthenticated ||
    !['confirmed', 'rescheduled'].includes(booking.lifecycle) ||
    !/^[a-f0-9]{64}$/.test(booking.bookingKey) ||
    !Number.isSafeInteger(booking.version) ||
    booking.version < 1 ||
    !Number.isFinite(booking.sourceReceivedAt.getTime()) ||
    booking.sourceReceivedAt > now ||
    !Array.isArray(booking.dates)
  )
    return null;

  // A single explicit departure avoids treating a connection or return as the start of a trip.
  const [value] = booking.dates;
  if (booking.dates.length !== 1 || !value || typeof value !== 'object') return null;
  const { dateRole, what, iso, lifecycle, bookingIdentity } = value;
  if (
    dateRole !== 'event_start' ||
    typeof what !== 'string' ||
    !/\bflight\s+(?:departs?\b|[A-Z]{3}\s+to\s+[A-Z]{3}\b)/i.test(what) ||
    typeof iso !== 'string' ||
    lifecycle !== booking.lifecycle ||
    typeof bookingIdentity !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{1,159}$/.test(bookingIdentity) ||
    emailBookingKey(agentId, bookingIdentity) !== booking.bookingKey
  )
    return null;
  const instant = calendarSourceInstant(iso);
  if (instant === undefined || instant <= now.getTime()) return null;
  const departureDay = ownerLocalDay(timeZone, new Date(instant));
  const today = ownerLocalDay(timeZone, now);
  if ((Date.parse(departureDay) - Date.parse(today)) / DAY_MS > 7) return null;

  const creationKey = tripPackMomentKey(booking.bookingKey);
  const key =
    booking.lifecycle === 'rescheduled'
      ? tripPackMomentKey(booking.bookingKey, booking.version)
      : creationKey;
  const title = `Trip plan · ${departureDay}`;
  const schedule = `A confirmed booking shows a flight departure on ${ownerDateTime(new Date(instant).toISOString(), timeZone, now)} (your time).`;
  const preparation =
    'Check the current itinerary, travel documents and airport transfer before departure.';
  const text = `${schedule} Suggested planning item: ${preparation}`;
  const initialNotes = [
    { title: 'Confirmed departure', details: schedule },
    { title: 'Review departure preparations', details: preparation },
  ];
  return {
    kind: 'trip-pack',
    key,
    text,
    priority: 40,
    bookingSource: { bookingKey: booking.bookingKey, version: booking.version },
    card: {
      kind: 'proactive-alert',
      id: key,
      category: 'commitment',
      urgencyLabel: 'Planning suggestion',
      title,
      summary: schedule,
      details: [{ label: 'Suggested planning item', value: preparation }],
    },
    suggestion: {
      summary: `Propose ${title}`,
      proposedAction: `Request owner approval to create the situation pack using situations.change with exactly these arguments: ${JSON.stringify(
        { action: 'create', creationKey, title, initialNotes },
      )}. These are planning notes only. Do not change reservations, reminders, calendars or messages.`,
      sourceRef: key,
      expiresAt: new Date(instant),
    },
  };
}
