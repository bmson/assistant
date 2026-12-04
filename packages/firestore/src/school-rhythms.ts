import {
  type SchoolRhythmRepository,
  schoolRhythmKey,
  schoolRhythmRecord,
} from '@assistant/persistence';
import { decodeRecord, encodeRecord, type InstallationStore } from './store.js';

export function createFirestoreSchoolRhythmRepository(
  store: InstallationStore,
): SchoolRhythmRepository {
  function readRow(value: unknown, ownerId: string, childId: string) {
    const row = decodeRecord<{ id: string; agentId: string; revision: string; record: unknown }>(
      value,
    );
    const record = schoolRhythmRecord.parse(row.record);
    if (
      record.ownerId !== ownerId ||
      record.childId !== childId ||
      row.agentId !== ownerId ||
      row.id !== schoolRhythmKey(ownerId, childId) ||
      row.revision !== record.revision
    )
      throw new Error('School rhythm identity mismatch');
    return record;
  }
  return {
    async read(ownerId, childId) {
      const row = await store.doc('schoolRhythms', schoolRhythmKey(ownerId, childId)).get();
      return row.exists ? readRow(row.data(), ownerId, childId) : null;
    },
    change(expectedRevision, input) {
      const record = schoolRhythmRecord.parse(input);
      const { ownerId, childId, revision } = record;
      const id = schoolRhythmKey(ownerId, childId);
      const ref = store.doc('schoolRhythms', id);
      return store.db.runTransaction(async (tx) => {
        const [owner, prior] = await tx.getAll(store.doc('agents', ownerId), ref);
        if (owner?.get('id') !== ownerId || !prior) return false;
        const current = prior.exists ? readRow(prior.data(), ownerId, childId) : null;
        if ((current?.revision ?? null) !== expectedRevision) return false;
        tx.set(ref, encodeRecord({ id, agentId: ownerId, revision, record }));
        return true;
      });
    },
  };
}
