import {
  isPulseKindDisabled,
  type LeaveTripPlan,
  type LeaveTripRepository,
  leaveTripCalendarCurrent,
  leaveTripMomentKey,
  leaveTripPlaces,
  leaveTripRecord,
  matchesLeaveTripPhonePublication,
  matchesLeaveTripPush,
  savedPlaceRecord,
} from '@assistant/persistence';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import type { Db } from './client.js';
import { readLockedPostgresHouseholdCalendar } from './google-calendar-connection-repository.js';
import {
  lockPostgresPrivacyObservationFence,
  postgresPrivacyObservationFence,
} from './privacy-erasure-repository.js';
import {
  conversations,
  leaveTrips,
  messages,
  notificationPrefs,
  pulseCardRatings,
  savedPlaces,
} from './schema.js';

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

export async function postgresLeaveAlertsEnabled(db: Pick<Db, 'select'>, agentId: string) {
  const [prefs] = await db
    .select({
      disabled: notificationPrefs.disabledPulseKinds,
    })
    .from(notificationPrefs)
    .where(eq(notificationPrefs.agentId, agentId));
  return !isPulseKindDisabled('event-lead', false, prefs?.disabled);
}

export function createPostgresLeaveTripRepository(db: Db): LeaveTripRepository {
  return {
    alertsEnabled: (agentId) => postgresLeaveAlertsEnabled(db, agentId),
    deliveryRecord: (agentId, deliveryKey, target) =>
      db.transaction(async (tx) => {
        await lockPostgresPrivacyObservationFence(tx, agentId);
        const record = await readPostgresLeaveTrip(tx, agentId);
        if (
          !matchesLeaveTripPush(record, deliveryKey) ||
          !(await postgresLeaveAlertsEnabled(tx, agentId)) ||
          !(await postgresLeaveTripAuthority(tx as unknown as Db, agentId, record.plan))
        )
          return null;
        // PostgreSQL allocates a random message ID. The publication transaction
        // binds that ID to the occurrence before the owner gives any feedback.
        const momentKey = leaveTripMomentKey(agentId, record.plan);
        const [notice] = await tx
          .select({
            id: messages.id,
            conversationId: messages.conversationId,
            parts: messages.parts,
          })
          .from(messages)
          .innerJoin(conversations, eq(conversations.id, messages.conversationId))
          .innerJoin(pulseCardRatings, eq(pulseCardRatings.messageId, messages.id))
          .where(
            and(
              eq(pulseCardRatings.agentId, agentId),
              eq(pulseCardRatings.cardId, momentKey),
              eq(messages.id, target.messageId),
              eq(messages.conversationId, target.conversationId),
              eq(conversations.agentId, agentId),
              eq(conversations.channel, 'chat'),
              eq(messages.role, 'assistant'),
              eq(messages.origin, 'assistant'),
              isNull(messages.taskId),
              isNull(messages.hiddenAt),
            ),
          );
        return notice?.id === target.messageId &&
          notice.conversationId === target.conversationId &&
          matchesLeaveTripPhonePublication(momentKey, notice.parts, deliveryKey)
          ? record
          : null;
      }),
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
