import {
  type CareCoverageWeek,
  type CareCoverageWitness,
  type CareWeekRequest,
  isWeeklyCareRequest,
} from '../../proactive/care-coverage.js';
import { resolveTimeWindow } from '../read-intent.js';

export type WeeklyCareReader = (
  request: CareWeekRequest,
  onAssessment?: (witness: CareCoverageWitness) => void,
) => Promise<CareCoverageWeek>;

export function weeklyCareRequest(text: string, timeZone: string, askedAt: Date) {
  if (!isWeeklyCareRequest(text)) return undefined;
  const window = resolveTimeWindow(text, 'calendar', false, { now: askedAt, timeZone });
  if (!window) return undefined;
  return new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' }).format(
    new Date(window.timeMin),
  );
}

/** Also usable as a section of the Sunday review once its consumer is composed. */
export function renderWeeklyCare(week: CareCoverageWeek, weekStart: string): string {
  const heading = `**School and care · Week of ${weekStart}**`;
  if (week.status === 'unverified')
    return `${heading}\n\nCoverage unverified. Current school and care settings or source permissions could not be confirmed.`;

  const rows = week.days.filter(
    (day) => day.school !== 'no-closure' || Boolean(day.holidays?.length),
  );
  if (!rows.length)
    return `${heading}\n\nNo school closures or early dismissals in the verified school sources.`;
  const lines = rows.map((day) => {
    const time = (instant: string) =>
      new Intl.DateTimeFormat('en-US', {
        timeZone: day.timeZone,
        hour: 'numeric',
        minute: '2-digit',
      }).format(new Date(instant));
    const interval = ({ start, end }: { start: string; end: string }) =>
      `${time(start)}–${time(end)}`;
    const school =
      day.school === 'closed'
        ? 'School closed'
        : day.pickupAt
          ? `Early dismissal · Pick up at ${time(day.pickupAt)}`
          : day.school === 'unverified'
            ? 'School status unverified'
            : '';
    const camp = !day.requiredCare
      ? ''
      : day.camp === 'none'
        ? 'No camp during care hours'
        : day.camp === 'unverified'
          ? 'Camp coverage unverified'
          : '';
    const coverage =
      day.coverage === 'uncovered'
        ? `Uncovered ${day.gaps.map(interval).join(', ')}`
        : day.coverage === 'covered'
          ? `Covered ${day.requiredCare ? interval(day.requiredCare) : ''}`.trim()
          : day.coverage === 'exempt'
            ? 'Care exemption recorded'
            : day.coverage === 'unverified'
              ? `Coverage unverified${day.requiredCare ? ` for ${interval(day.requiredCare)}` : ''}`
              : '';
    const context = day.holidays?.join(', ') ?? 'Holiday source unverified';
    const label = day.childLabel ? ` · ${day.childLabel}` : '';
    return `- ${day.date}${label} · ${[school, context, camp, coverage].filter(Boolean).join(' · ')}`;
  });
  return `${heading}\n\n${lines.join('\n')}`;
}
