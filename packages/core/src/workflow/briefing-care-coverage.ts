import { type BriefingSchoolCarePublication, ownerLocalDay } from '@assistant/persistence';
import { type CareCoverageWitness, extendedCareFinding } from '../proactive/care-coverage.js';
import type { WeeklyCareReader } from './executor/care-read.js';

export async function readMorningCareCoverage(
  readCare: WeeklyCareReader,
  ownerId: string,
  timeZone: string,
  scheduledAt: Date,
  now: Date,
) {
  const ownerDay = ownerLocalDay(timeZone, scheduledAt);
  if (ownerLocalDay(timeZone, now) !== ownerDay) return [];
  const ownerDate = Date.parse(ownerDay);
  const dayMs = 86_400_000;
  // Across the date line a school can be two civil dates away from the owner.
  const weeks = new Set(
    [-2, 0, 2].map((offset) => {
      const time = ownerDate + offset * dayMs;
      const weekday = new Date(time).getUTCDay() || 7;
      return new Date(time - (weekday - 1) * dayMs).toISOString().slice(0, 10);
    }),
  );
  const results = await Promise.all(
    [...weeks].map(async (weekStart) => {
      let witness: CareCoverageWitness | undefined;
      const week = await readCare(
        { ownerId, weekStart, timeZone, now, schoolDayAt: scheduledAt },
        (value) => {
          witness = value;
        },
      );
      if (week.status !== 'assessed' || !witness || witness.expiresAt <= now) return [];
      const { caregiverFences, carePlanFences, expiresAt, onCall } = witness;
      return week.days.flatMap((day) => {
        if (
          ownerLocalDay(day.timeZone, scheduledAt) !== day.date ||
          ownerLocalDay(day.timeZone, now) !== day.date
        )
          return [];
        const plan = carePlanFences?.find(
          (row) => row.ownerId === ownerId && row.childId === day.childId,
        );
        const finding = extendedCareFinding(day, now);
        if (!plan || !finding) return [];
        const { endsAt, ...item } = finding;
        const caregiver =
          day.extendedCare?.caregiver &&
          caregiverFences?.find(({ childId }) => childId === day.childId)?.source;
        return [
          {
            item: { ...item, date: day.date },
            source: {
              plan,
              ...(caregiver && { caregiver }),
              ...(day.extendedCare?.onCallUsed && onCall && { onCall }),
              ownerDay,
              ownerTimeZone: timeZone,
              schoolDay: day.date,
              schoolTimeZone: day.timeZone,
              expiresAt,
              endsAt,
            } satisfies BriefingSchoolCarePublication,
          },
        ];
      });
    }),
  );
  return results.flat();
}
