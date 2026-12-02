import { ownerLocalDay, WEEKLY_REVIEW_SCHEDULE } from '@assistant/persistence';
import { calendarCivilBoundary } from './calendar-read-window.js';
import { nextRun } from './schedule-time.js';

function addDays(date: string, days: number): string {
  const instant = new Date(`${date}T00:00:00Z`);
  instant.setUTCDate(instant.getUTCDate() + days);
  return instant.toISOString().slice(0, 10);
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
