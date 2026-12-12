import { randomUUID } from 'node:crypto';
import {
  isWeeklyReviewSchedule,
  type Records,
  WEEKLY_REVIEW_SCHEDULE,
  weeklyRenewalGrantKey,
  weeklyRenewalGrantRevision,
} from '@assistant/persistence';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { FirestoreScheduleRepository } from './schedules.js';
import { decodeRecord, type InstallationStore } from './store.js';

export function firestoreWeeklyRenewalSettings(store: InstallationStore, agentId: string) {
  const schedule = async () => {
    const row = await new FirestoreScheduleRepository(store).getByName(
      agentId,
      WEEKLY_REVIEW_SCHEDULE.name,
    );
    return row && isWeeklyReviewSchedule(row) ? row : null;
  };
  return {
    async read() {
      const row = await schedule();
      if (!row) return undefined;
      const key = weeklyRenewalGrantKey(agentId, row.id);
      return Boolean(
        weeklyRenewalGrantRevision(
          (await store.doc('maintenanceCursors', key).get()).get('cursor'),
        ),
      );
    },
    async set(enabled: boolean) {
      const row = await schedule();
      if (!row) return false;
      return store.db.runTransaction(async (tx) => {
        await assertPrivacyErasureInactiveInTransaction(tx, store, agentId);
        const owner = await tx.get(store.doc('agents', agentId));
        const current = decodeRecord<Records['schedules'] | undefined>(
          (await tx.get(store.doc('schedules', row.id))).data(),
        );
        if (
          owner.get('id') !== agentId ||
          current?.id !== row.id ||
          current.agentId !== agentId ||
          !isWeeklyReviewSchedule(current)
        )
          return false;
        const key = weeklyRenewalGrantKey(agentId, row.id);
        const ref = store.doc('maintenanceCursors', key);
        const existing = weeklyRenewalGrantRevision((await tx.get(ref)).get('cursor'));
        if (Boolean(existing) === enabled) return true;
        tx.set(ref, {
          name: key,
          cursor: enabled ? `weekly-renewals:v1:${randomUUID()}` : 'off',
          updatedAt: store.now(),
        });
        return true;
      });
    },
  };
}
