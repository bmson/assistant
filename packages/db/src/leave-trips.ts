import {
  type LeaveTripPlan,
  type LeaveTripRepository,
  leaveTripCalendarCurrent,
  leaveTripPlaces,
  leaveTripRecord,
  savedPlaceRecord,
} from '@assistant/persistence';
import { and, eq, isNotNull } from 'drizzle-orm';
import type { Db } from './client.js';
import { readLockedPostgresHouseholdCalendar } from './google-calendar-connection-repository.js';
import {
  lockPostgresPrivacyObservationFence,
  postgresPrivacyObservationFence,
} from './privacy-erasure-repository.js';
import { leaveTrips, savedPlaces } from './schema.js';

export async function readPostgresLeaveTrip(db: Pick<Db, 'select'>, agentId: string) {
  const [row] = await db.select().from(leaveTrips).where(eq(leaveTrips.agentId, agentId));
  if (!row) return null;
  const record = leaveTripRecord.parse(row.record);
  if (record.agentId !== agentId || record.revision !== row.revision)
    throw new Error('Leave trip identity mismatch');
  return record;
}

/** The caller holds the owner lock shared by saved-place writes and erasure. */
export async function postgresLeaveTripAuthority(db: Db, agentId: string, plan: LeaveTripPlan) {
  const { base } = await readLockedPostgresHouseholdCalendar(db, agentId);
  if (!leaveTripCalendarCurrent(plan, base, agentId)) return false;
  const rows = await db
    .select()
    .from(savedPlaces)
    .where(and(eq(savedPlaces.agentId, agentId), isNotNull(savedPlaces.details)));
  return !!leaveTripPlaces(
    plan,
    rows
      .map((row) => savedPlaceRecord.parse(row))
      .flatMap(({ id, revision, details }) => (details ? [{ id, revision, details }] : [])),
  );
}

export function createPostgresLeaveTripRepository(db: Db): LeaveTripRepository {
  return {
    read(agentId) {
      return db.transaction(async (tx) => ({
        generation: await postgresPrivacyObservationFence(tx as unknown as Db, agentId),
        record: await readPostgresLeaveTrip(tx, agentId),
      }));
    },
    change(input) {
      const { generation, requireAuthority } = input;
      const record = leaveTripRecord.parse(input.record);
      const { agentId, revision } = record;
      return db.transaction(async (tx) => {
        if ((await lockPostgresPrivacyObservationFence(tx, agentId)) !== generation) return false;
        const current = await readPostgresLeaveTrip(tx, agentId);
        if (
          'expectedRevision' in input
            ? (current?.revision ?? null) !== input.expectedRevision
            : (current?.plan.grantId ?? null) !== input.expectedGrantId
        )
          return false;
        if (
          requireAuthority &&
          !(await postgresLeaveTripAuthority(tx as unknown as Db, agentId, record.plan))
        )
          return false;
        await tx
          .insert(leaveTrips)
          .values({ agentId, revision, record })
          .onConflictDoUpdate({ target: leaveTrips.agentId, set: { revision, record } });
        return true;
      });
    },
  };
}
