import type { NewsProfile, NewsProfileRepository } from '@assistant/persistence';
import { decodeRecord, encodeRecord, type InstallationStore } from './store.js';

export function createFirestoreNewsProfileRepository(
  store: InstallationStore,
): NewsProfileRepository {
  function decode(snapshot: FirebaseFirestore.DocumentSnapshot, agentId: string) {
    if (!snapshot.exists) return null;
    const profile = decodeRecord<NewsProfile>(snapshot.data());
    if (profile.agentId !== agentId) throw new Error('News profile owner mismatch');
    return profile;
  }

  return {
    async read(agentId) {
      return decode(await store.doc('newsProfiles', agentId).get(), agentId);
    },
    async save(profile, expectedRevision) {
      const ref = store.doc('newsProfiles', profile.agentId);
      return store.db.runTransaction(async (transaction) => {
        const current = decode(await transaction.get(ref), profile.agentId);
        if ((current?.revision ?? null) !== expectedRevision) return false;
        transaction.set(ref, encodeRecord(profile));
        return true;
      });
    },
  };
}
