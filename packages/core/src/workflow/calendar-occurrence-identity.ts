import type { BriefingCalendarEvent } from './briefing.js';

/** Cross-calendar identity requires an exact provider UID and occurrence instance. */
export function canonicalEventIdentity(event: BriefingCalendarEvent): string | undefined {
  const valid = (value: string | undefined) => Boolean(value && Number.isFinite(Date.parse(value)));
  const occurrence = (value: string) =>
    /^\d{4}-\d{2}-\d{2}$/.test(value)
      ? `date:${value}`
      : `instant:${new Date(value).toISOString()}`;
  const uid = event.iCalUID?.trim();
  if (uid && event.originalStartTime && valid(event.originalStartTime)) {
    return `ical:${uid}\0instance:${occurrence(event.originalStartTime)}`;
  }
  if (uid && !event.recurringEventId && valid(event.start) && valid(event.end)) {
    return `ical:${uid}\0bounds:${occurrence(event.start)}\0${occurrence(event.end)}`;
  }
  // This identifies only this calendar's provider row, never a cross-calendar copy.
  if (
    event.calendarId &&
    event.eventId &&
    event.originalStartTime &&
    valid(event.originalStartTime)
  ) {
    return `calendar:${event.calendarId}\0event:${event.eventId}\0instance:${occurrence(event.originalStartTime)}`;
  }
  if (event.calendarId && event.eventId && !event.recurringEventId) {
    return `calendar:${event.calendarId}\0event:${event.eventId}`;
  }
  return undefined;
}
