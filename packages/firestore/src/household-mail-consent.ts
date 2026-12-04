import {
  emptyHouseholdMailConsent,
  type HouseholdMailConsentRepository,
  householdMailConsent,
} from '@assistant/persistence';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { documentKey, encodeRecord, type InstallationStore } from './store.js';

export function createFirestoreHouseholdMailConsentRepository(
  store: InstallationStore,
): HouseholdMailConsentRepository {
  const record = (ownerId: string) => store.doc('householdMailConsentRecords', ownerId);
  return {
    read: (ownerId) =>
      store.db.runTransaction(
        async (tx) => {
          await assertPrivacyErasureInactiveInTransaction(tx, store, ownerId);
          const doc = await tx.get(record(ownerId));
          if (!doc.exists) return null;
          if (doc.get('agentId') !== ownerId) throw new Error('Mail consent owner mismatch.');
          return householdMailConsent.parse(doc.get('state'));
        },
        { readOnly: true },
      ),
    replace: (ownerId, expected, next) =>
      store.db.runTransaction(async (tx) => {
        await assertPrivacyErasureInactiveInTransaction(tx, store, ownerId);
        const ref = record(ownerId);
        const snapshot = await tx.get(ref);
        const previous = snapshot.exists ? householdMailConsent.parse(snapshot.get('state')) : null;
        if (snapshot.exists && snapshot.get('agentId') !== ownerId)
          throw new Error('Mail consent owner mismatch.');
        const state = householdMailConsent.parse(next);
        if (
          (previous?.revision ?? null) !== expected ||
          (previous && previous.epoch !== state.epoch)
        )
          return false;
        tx.set(ref, encodeRecord({ agentId: ownerId, state }));
        return true;
      }),
  };
}

/** Scrub a quiescent restored installation before admitting the new epoch. */
export async function prepareRestoredHouseholdMailConsent(
  store: InstallationStore,
  ownerId: string,
  epoch: string,
) {
  const state = householdMailConsent.parse(emptyHouseholdMailConsent(epoch));
  await store.db.runTransaction(async (tx) => {
    await assertPrivacyErasureInactiveInTransaction(tx, store, ownerId);
    const ref = store.doc('householdMailConsentRecords', ownerId);
    const [owners, prior] = await Promise.all([
      tx.get(store.collection('agents').limit(2)),
      tx.get(ref),
    ]);
    if (
      owners.size !== 1 ||
      owners.docs[0]?.id !== documentKey(ownerId) ||
      owners.docs[0]?.get('id') !== ownerId ||
      (prior.exists && prior.get('agentId') !== ownerId)
    )
      throw new Error('Mail recovery requires the restored installation owner.');
    if (prior.get('state.epoch') === epoch)
      throw new Error('Recovery requires a fresh mail epoch.');
    tx.set(ref, encodeRecord({ agentId: ownerId, state }));
  });
}
