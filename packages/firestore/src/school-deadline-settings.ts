import { randomUUID } from 'node:crypto';
import { DAILY_BRIEFING, readSchoolDeadlinePreference } from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { documentKey, type InstallationStore } from './store.js';

async function schoolSchedule(store: InstallationStore, ownerId: string, tx?: Transaction) {
  const query = store
    .collection('schedules')
    .where('agentId', '==', ownerId)
    .where('name', '==', DAILY_BRIEFING)
    .limit(2);
  const { docs } = await (tx ? tx.get(query) : query.get());
  const doc = docs[0];
  if (
    docs.length !== 1 ||
    !doc ||
    typeof doc.get('id') !== 'string' ||
    documentKey(doc.get('id')) !== doc.id ||
    doc.get('agentId') !== ownerId
  )
    return;
  return {
    id: doc.get('id') as string,
    taskTemplate: doc.get('taskTemplate'),
    enabled: doc.get('enabled') === true,
    ref: doc.ref,
  };
}
export async function readFirestoreSchoolDeadlinePreference(
  store: InstallationStore,
  ownerId: string,
  tx?: Transaction,
) {
  return readSchoolDeadlinePreference(await schoolSchedule(store, ownerId, tx));
}
export async function setFirestoreSchoolDeadlinePreference(
  store: InstallationStore,
  ownerId: string,
  enabled: boolean,
) {
  return store.db.runTransaction(async (tx) => {
    const owner = await tx.get(store.doc('agents', ownerId));
    if (owner.get('id') !== ownerId) return false;
    await assertPrivacyErasureInactiveInTransaction(tx, store, ownerId);
    const schedule = await schoolSchedule(store, ownerId, tx);
    const template = schedule?.taskTemplate as Record<string, unknown> | null;
    if (!schedule || template?.job !== 'briefing.compose') return false;
    const current = readSchoolDeadlinePreference(schedule);
    if (Boolean(current) === enabled) return true;
    tx.update(schedule.ref, {
      taskTemplate: { ...template, schoolDeadlineRevision: enabled ? randomUUID() : null },
      updatedAt: store.now(),
    });
    return true;
  });
}
