import { type EveningScheduleFence, nextCivilDay } from '@assistant/persistence';
import { ownerDateTime } from '../owner-text.js';
import {
  calendarCivilBoundary,
  calendarSourceInstant,
  calendarSourceInterval,
} from '../workflow/calendar-read-window.js';
import type { WeeklyCareReader } from '../workflow/executor/care-read.js';
import type { CareCoverageWitness } from './care-coverage.js';

export function eveningSchoolWeeks(tomorrow: string): string[] {
  const civilDay = new Date(`${tomorrow}T00:00:00Z`);
  // At opposite sides of the date line, the school's date can be two days
  // from the owner's. Consult each school week that can overlap tomorrow.
  return [
    ...new Set(
      [-2, 0, 2].map((days) => {
        const monday = new Date(civilDay);
        monday.setUTCDate(monday.getUTCDate() + days);
        monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
        return monday.toISOString().slice(0, 10);
      }),
    ),
  ];
}

export async function eveningCareCards(
  reader: WeeklyCareReader,
  { tomorrow, timeZone }: EveningScheduleFence,
  ownerId: string,
) {
  const start = calendarCivilBoundary(tomorrow, timeZone);
  const end = calendarCivilBoundary(nextCivilDay(tomorrow), timeZone);
  if (start === undefined || end === undefined || end <= start) return [];
  const now = new Date();
  const weeks = await Promise.all(
    eveningSchoolWeeks(tomorrow)
      .map(async (weekStart) => {
        let witness: CareCoverageWitness | undefined;
        const coverage = await reader({ ownerId, timeZone, weekStart, now }, (current) => {
          witness = current;
        });
        return { coverage, witness };
      })
      .map((read) => read.catch(() => null)),
  );
  const checked = await Promise.all(
    weeks.map(async (week) => {
      if (week?.coverage.status !== 'assessed') return [];
      const current = await week.witness?.isCurrent(new Date()).catch(() => false);
      return current ? week.coverage.days : [];
    }),
  );

  return checked
    .flat()
    .flatMap(({ date, childId, school, pickupAt, coverage, gaps, extendedCare }) => {
      const pickup =
        school === 'early-dismissal' && pickupAt ? calendarSourceInstant(pickupAt) : undefined;
      const hasPickup = pickup !== undefined && pickup >= start && pickup < end;
      const uncovered =
        coverage === 'uncovered' && !extendedCare
          ? gaps
              .flatMap((gap) => {
                const interval = calendarSourceInterval(gap);
                if (!interval || interval.start >= end || interval.end <= start) return [];
                return [
                  {
                    start: new Date(Math.max(interval.start, start)).toISOString(),
                    end: new Date(Math.min(interval.end, end)).toISOString(),
                  },
                ];
              })
              .slice(0, 4)
          : [];
      if (!hasPickup && !uncovered.length) return [];
      return [
        {
          pickup: uncovered.length ? undefined : pickup,
          part: {
            type: 'data-card',
            data: {
              kind: 'proactive-alert',
              id: `evening-care:${tomorrow}:${childId}:${date}`,
              category: 'event',
              urgencyLabel: 'Tomorrow',
              title: uncovered.length
                ? 'Care coverage gap tomorrow'
                : 'Earlier school pickup tomorrow',
              summary: uncovered.length
                ? 'Review the times without confirmed care.'
                : 'Check the pickup plan.',
              details: [
                ...(hasPickup && pickupAt
                  ? [{ label: 'Pickup', value: ownerDateTime(pickupAt, timeZone) }]
                  : []),
                ...uncovered.map(({ start, end }) => ({
                  label: 'Uncovered',
                  value: `${ownerDateTime(start, timeZone)} to ${ownerDateTime(end, timeZone)}`,
                })),
              ],
            },
          },
        },
      ];
    });
}
