import {
  type ConfirmedCareFence,
  confirmedCareIsCurrent,
  erasedHouseholdCalendarConsent,
  type HouseholdCalendarConsentRepository,
  householdCalendarConsent,
} from '@assistant/persistence';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { decodeRecord, documentKey, encodeRecord, type InstallationStore } from './store.js';

export async function firestoreConfirmedCareCurrent(
  tx: FirebaseFirestore.Transaction,
  store: InstallationStore,
  ownerId: string,
  fence: ConfirmedCareFence,
  now = () => new Date(),
): Promise<boolean> {
  await assertPrivacyErasureInactiveInTransaction(tx, store, ownerId);
  const record = (await tx.get(store.doc('householdCalendarConsentRecords', ownerId))).data();
  return (
    record?.agentId === ownerId &&
    confirmedCareIsCurrent(decodeRecord(record.state), ownerId, fence, now())
  );
}

export function createFirestoreHouseholdCalendarConsentRepository(
  store: InstallationStore,
  recoveryEpoch?: string,
): HouseholdCalendarConsentRepository {
  const read = (value: unknown, ownerId: string) => {
    const record = decodeRecord<{ agentId?: unknown; state?: unknown }>(value);
    if (record?.agentId !== ownerId) throw new Error('Household Calendar owner mismatch');
    return householdCalendarConsent.parse(record.state);
  };
  const ref = (ownerId: string) => store.doc('householdCalendarConsentRecords', ownerId);
  return {
    read(ownerId) {
      return store.db.runTransaction(
        async (tx) => {
          await assertPrivacyErasureInactiveInTransaction(tx, store, ownerId);
          const doc = await tx.get(ref(ownerId));
          const state = doc.exists ? read(doc.data(), ownerId) : null;
          if ((state?.recoveryEpoch ?? undefined) !== recoveryEpoch)
            throw new Error('Calendar recovery is not confirmed.');
          return state;
        },
        { readOnly: true },
      );
    },
    replace(ownerId, expected, next) {
      const state = householdCalendarConsent.parse({ ...next, recoveryEpoch });
      return store.db.runTransaction(async (tx) => {
        await assertPrivacyErasureInactiveInTransaction(tx, store, ownerId);
        const record = ref(ownerId);
        const current = await tx.get(record);
        const live = current.exists ? read(current.data(), ownerId) : null;
        if ((live?.revision ?? null) !== expected || live?.recoveryEpoch !== recoveryEpoch)
          return false;
        tx.set(record, encodeRecord({ agentId: ownerId, state }));
        return true;
      });
    },
  };
}

/** Run on a quiescent raw restore before serving a copied installation. */
export async function prepareRestoredHouseholdCalendarConsent(
  store: InstallationStore,
  ownerId: string,
  recoveryEpoch: string,
) {
  await store.db.runTransaction(async (tx) => {
    await assertPrivacyErasureInactiveInTransaction(tx, store, ownerId);
    const current = store.doc('householdCalendarConsentRecords', ownerId);
    const preview = store.doc('householdCalendarConsents', ownerId);
    const [snapshot, owners, prior] = await Promise.all([
      tx.get(preview),
      tx.get(store.collection('agents').limit(2)),
      tx.get(current),
    ]);
    if (
      owners.size !== 1 ||
      owners.docs[0]?.get('id') !== ownerId ||
      owners.docs[0]?.id !== documentKey(ownerId)
    )
      throw new Error('Household Calendar owner mismatch');
    if (prior.get('state.recoveryEpoch') === recoveryEpoch)
      throw new Error('Recovery requires a fresh Calendar epoch.');
    const reset = householdCalendarConsent.parse(erasedHouseholdCalendarConsent(recoveryEpoch));
    tx.set(current, encodeRecord({ agentId: ownerId, state: reset }));
    if (snapshot.exists) tx.set(preview, encodeRecord(reset));
  });
}
