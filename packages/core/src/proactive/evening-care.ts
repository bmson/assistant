import type { EveningScheduleFence } from '@assistant/persistence';
import { ownerDateTime } from '../owner-text.js';
import type { WeeklyCareReader } from '../workflow/executor/care-read.js';
import type { CareCoverageWitness } from './care-coverage.js';

export async function eveningCareCards(
  reader: WeeklyCareReader,
  { tomorrow, timeZone }: EveningScheduleFence,
  ownerId: string,
) {
  const monday = new Date(`${tomorrow}T00:00:00Z`);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  let witness: CareCoverageWitness | undefined;
  const coverage = await reader(
    { ownerId, timeZone, weekStart: monday.toISOString().slice(0, 10), now: new Date() },
    (current) => {
      witness = current;
    },
  );
  if (coverage.status !== 'assessed' || !(await witness?.isCurrent(new Date()))) return [];
  return coverage.days
    .filter(({ date, timeZone: zone }) => date === tomorrow && zone === timeZone)
    .flatMap(({ childId, school, pickupAt, coverage, gaps }) => {
      const hasGap = coverage === 'uncovered' && gaps.length > 0;
      if (!hasGap && !(school === 'early-dismissal' && pickupAt)) return [];
      return [
        {
          type: 'data-card',
          data: {
            kind: 'proactive-alert',
            id: `evening-care:${tomorrow}:${childId}`,
            category: 'event',
            urgencyLabel: 'Tomorrow',
            title: hasGap ? 'Care coverage gap tomorrow' : 'Earlier school pickup tomorrow',
            summary: hasGap ? 'Review the times without confirmed care.' : 'Check the pickup plan.',
            details: [
              ...(school === 'early-dismissal' && pickupAt
                ? [{ label: 'Pickup', value: ownerDateTime(pickupAt, timeZone) }]
                : []),
              ...(hasGap
                ? gaps.slice(0, 4).map(({ start, end }) => ({
                    label: 'Uncovered',
                    value: `${ownerDateTime(start, timeZone)} to ${ownerDateTime(end, timeZone)}`,
                  }))
                : []),
            ],
          },
        },
      ];
    });
}
