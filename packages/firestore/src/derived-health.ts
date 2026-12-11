import { type DerivedHealthRepository, derivedHealthRecord } from '@assistant/persistence';
import { FirestoreOwnerAuthRepository, OwnerAuthRejectedError } from './owner-auth.js';
import { privacyErasureGeneration } from './privacy-erasure.js';
import type { InstallationStore } from './store.js';

export function firestoreDerivedHealth(
  store: InstallationStore,
  authenticatedDeviceId?: string,
): DerivedHealthRepository {
  const ownerAuth = new FirestoreOwnerAuthRepository(store);
  return {
    transact: (ownerId, observe, options) =>
      store.db.runTransaction(async (tx) => {
        if (authenticatedDeviceId !== undefined) {
          // Device revocation updates the same document. The check stays in
          // this transaction so Firestore revalidates it on a racing commit.
          const device = await ownerAuth.getDevice(authenticatedDeviceId, tx);
          if (!device || device.revokedAt !== null)
            throw new OwnerAuthRejectedError('device_unknown');
        }
        const generation = privacyErasureGeneration(
          await tx.get(store.doc('privacyErasureJobs', ownerId)),
          ownerId,
        );
        const ref = store.doc('derivedHealth', ownerId);
        const row = await tx.get(ref);
        if (row.exists && row.get('agentId') !== ownerId) throw new Error('Invalid health scope');
        const prefs = options?.readShortNightPreference
          ? await tx.get(store.doc('notificationPrefs', ownerId))
          : null;
        const { next, result } = observe(
          row.exists ? derivedHealthRecord.parse(row.get('state')) : null,
          generation,
          prefs?.get('agentId') === ownerId && prefs.get('shortNightEnabled') === true,
        );
        if (next) tx.set(ref, { agentId: ownerId, state: next });
        else if (next === null && row.exists) tx.delete(ref);
        return result;
      }),
  };
}
