import {
  CARE_LEAD_SCHEDULE,
  ownerLocalDay,
  WEEKLY_RENEWAL_LEAD_SCHEDULE,
  WEEKLY_REVIEW_SCHEDULE,
} from '@assistant/persistence';
import { calendarCivilBoundary } from './calendar-read-window.js';
import { nextRun } from './schedule-time.js';

function addDays(date: string, days: number): string {
  const instant = new Date(`${date}T00:00:00Z`);
  instant.setUTCDate(instant.getUTCDate() + days);
  return instant.toISOString().slice(0, 10);
}

/** A supplemental renewal occurrence is eligible only on its own civil date. */
export function weeklyRenewalLeadWindow(timeZone: string, now: Date) {
  const day = ownerLocalDay(timeZone, now);
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  if (!weekday) return null;
  const start = calendarCivilBoundary(day, timeZone);
  const end = calendarCivilBoundary(addDays(day, 1), timeZone);
  if (start === undefined || end === undefined) return null;
  const dueAt = nextRun(WEEKLY_RENEWAL_LEAD_SCHEDULE.cron, timeZone, new Date(start - 1));
  if (+dueAt >= end || dueAt > now) return null;
  const monday = addDays(day, 1 - weekday);
  return { dueAt, monday, lastDay: addDays(monday, 6), start: new Date(start), end: new Date(end) };
}

/** The morning Stack slot remains eligible through the end of the same local day. */
export function careLeadWindow(timeZone: string, now: Date, leadDays: 14 | 3 = 14) {
  const day = ownerLocalDay(timeZone, now);
  const startOfDay = calendarCivilBoundary(day, timeZone);
  if (startOfDay === undefined) return null;
  const dueAt = nextRun(CARE_LEAD_SCHEDULE.cron, timeZone, new Date(startOfDay - 1));
  if (dueAt > now) return null;
  const breakStart = addDays(day, leadDays);
  const weekday = new Date(`${breakStart}T00:00:00Z`).getUTCDay() || 7;
  const monday = addDays(breakStart, 1 - weekday);
  return { dueAt, breakStart, monday, lastDay: addDays(monday, 6) };
}

/** Sunday at 18:00 until Monday at 09:00, using the installation's civil time. */
export function weeklyReviewWindow(timeZone: string, now: Date) {
  const dueAt = nextRun(
    WEEKLY_REVIEW_SCHEDULE.cron,
    timeZone,
    new Date(now.getTime() - 26 * 3_600_000),
  );
  if (dueAt > now) return null;
  const monday = addDays(ownerLocalDay(timeZone, dueAt), 1);
  const start = calendarCivilBoundary(monday, timeZone);
  const end = calendarCivilBoundary(addDays(monday, 7), timeZone);
  const hour = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    hourCycle: 'h23',
  }).format(now);
  if (
    start === undefined ||
    end === undefined ||
    (now.getTime() >= start && (ownerLocalDay(timeZone, now) !== monday || Number(hour) >= 9))
  )
    return null;
  return { dueAt, monday, lastDay: addDays(monday, 6), start: new Date(start), end: new Date(end) };
}
