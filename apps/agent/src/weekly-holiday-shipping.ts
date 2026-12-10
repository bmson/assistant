import type { BriefingCalendarReader } from '@assistant/core';
import { type GoogleCalendarConnectionState, ownerLocalDay } from '@assistant/persistence';

const dayMs = 86_400_000;

export function holidayShippingAuthority(state: GoogleCalendarConnectionState | null) {
  const { connection, household } = state ?? {};
  if (connection?.status !== 'connected' || !household) return null;
  const holidays = household.choices
    .filter(({ purpose }) => purpose === 'holidays')
    .map(({ id }) => id);
  const carriers = household.choices
    .filter(({ purpose }) => purpose === 'household')
    .map(({ id }) => id);
  if (!holidays.length || !carriers.length) return null;
  return { connection: connection.id, revision: household.revision, holidays, carriers };
}

export async function readHolidayShipping(
  read: BriefingCalendarReader,
  authority: NonNullable<ReturnType<typeof holidayShippingAuthority>>,
  agentId: string,
  zone: string,
  now: Date,
) {
  const leadDay = ownerLocalDay(zone, now);
  const holidayDate = new Date(Date.parse(leadDay) + 21 * dayMs).toISOString().slice(0, 10);
  const window = await read({
    agentId,
    calendarIds: [...authority.holidays, ...authority.carriers],
    timeMin: now,
    timeMax: new Date(Date.parse(holidayDate) + 2 * dayMs),
  }).catch(() => null);
  if (!window?.complete) return null;

  const candidates = window.events.flatMap((holiday) => {
    if (
      holiday.status !== 'confirmed' ||
      !holiday.eventId ||
      !holiday.calendarId ||
      !authority.holidays.includes(holiday.calendarId) ||
      !holiday.allDay ||
      holiday.start !== holidayDate ||
      !/^.{1,100} National Day$/iu.test(holiday.summary)
    )
      return [];
    const cutoffs = window.events.filter(
      (cutoff) =>
        cutoff.status === 'confirmed' &&
        Boolean(cutoff.eventId) &&
        !cutoff.allDay &&
        Boolean(cutoff.calendarId && authority.carriers.includes(cutoff.calendarId)) &&
        cutoff.summary === `International shipping cutoff for ${holiday.summary}` &&
        /(?:Z|[+-]\d{2}:\d{2})$/u.test(cutoff.start) &&
        Date.parse(cutoff.start) > +now &&
        ownerLocalDay(zone, new Date(cutoff.start)) < holidayDate,
    );
    if (cutoffs.length !== 1) return [];
    const [cutoff] = cutoffs;
    if (!cutoff?.eventId || !cutoff.calendarId) return [];
    return [
      {
        title: holiday.summary,
        detail: `International shipping cutoff: ${new Intl.DateTimeFormat('en', {
          dateStyle: 'medium',
          timeStyle: 'short',
          timeZone: zone,
        }).format(new Date(cutoff.start))}. Check this cutoff if you plan to ship.`,
        source: {
          kind: 'holiday-shipping',
          holiday: {
            calendarId: holiday.calendarId,
            eventId: holiday.eventId,
            start: holiday.start,
          },
          cutoff: { calendarId: cutoff.calendarId, eventId: cutoff.eventId, start: cutoff.start },
        },
        leadDay,
      },
    ];
  });
  return candidates.length === 1 ? candidates[0] : null;
}
