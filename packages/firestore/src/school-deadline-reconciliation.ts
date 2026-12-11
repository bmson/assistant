import {
  hasSchoolFormDeadline,
  schoolDeadlineCheckpoint,
  schoolDeadlinePageSize,
  schoolDeadlineReconciliationKey,
  schoolDeadlineReconciliationSignals,
} from '@assistant/persistence';
import { FieldPath, Timestamp } from '@google-cloud/firestore';
import { privacyErasureGeneration } from './privacy-erasure.js';
import {
  readFirestoreSchoolDeadlineEvidence,
  readSchoolDeadlineMail,
} from './school-deadline-briefing.js';
import { readFirestoreSchoolDeadlinePreference } from './school-deadline-settings.js';
import { documentKey, encodeRecord, type InstallationStore } from './store.js';

function instant(value: string) {
  return new Timestamp(Math.floor(Date.parse(value) / 1000), Number(value.slice(-10, -1)));
}

function cursorTime(value: Timestamp) {
  return new Date(value.seconds * 1000)
    .toISOString()
    .replace(/\.\d{3}Z$/, `.${String(value.nanoseconds).padStart(9, '0')}Z`);
}

export async function reconcileFirestoreSchoolDeadlines(
  store: InstallationStore,
  ownerId: string,
  options: { limit?: number; now?: Date } = {},
) {
  const limit = schoolDeadlinePageSize(options.limit);
  return store.db.runTransaction(async (tx) => {
    const owners = await tx.get(store.collection('agents').limit(2));
    const owner = owners.docs[0];
    if (owners.size !== 1 || owner?.id !== documentKey(ownerId) || owner.get('id') !== ownerId)
      throw new Error('School deadline reconciliation owner is unavailable');
    const generation = privacyErasureGeneration(
      await tx.get(store.doc('privacyErasureJobs', ownerId)),
      ownerId,
    );
    const now = options.now ?? store.now();
    const preference = await readFirestoreSchoolDeadlinePreference(store, ownerId, tx);
    if (!preference) return { examined: 0, indexed: 0, complete: false };
    const scope = JSON.stringify([generation, preference.revision]);
    const name = schoolDeadlineReconciliationKey(ownerId);
    const ref = store.doc('maintenanceCursors', name);
    const saved = await tx.get(ref);
    const checkpoint = schoolDeadlineCheckpoint(saved.get('cursor'), ownerId, scope, now);
    if (checkpoint.complete) return { examined: 0, indexed: 0, complete: true };
    let query = store
      .collection('emailIngest')
      .where('agentId', '==', ownerId)
      .where('createdAt', '<=', instant(checkpoint.through))
      .orderBy('createdAt', 'desc')
      .orderBy(FieldPath.documentId(), 'desc');
    if (checkpoint.after)
      query = query.startAfter(instant(checkpoint.after.at), checkpoint.after.id);
    const page = await tx.get(query.limit(limit + 1));
    const batch = page.docs.slice(0, limit);
    const roots = batch
      .flatMap((doc) => readSchoolDeadlineMail(doc, ownerId))
      .filter(({ dates }) => hasSchoolFormDeadline(dates));
    const evidence = await readFirestoreSchoolDeadlineEvidence(store, ownerId, roots, now, tx);
    const projection = schoolDeadlineReconciliationSignals(
      evidence,
      ownerId,
      owner.get('timezone'),
      now,
      new Set(roots.map(({ id }) => id)),
    );
    const refs = projection.map((signal) => store.doc('signals', signal.id));
    const existing = refs.length ? await tx.getAll(...refs) : [];
    let indexed = 0;
    for (const [index, signal] of projection.entries()) {
      const previous = existing[index];
      const signalRef = refs[index];
      if (!signalRef || !previous) throw new Error('School deadline projection read is incomplete');
      if (previous.exists) continue;
      tx.create(signalRef, encodeRecord(signal));
      indexed++;
    }
    const complete = page.size <= limit;
    const last = batch.at(-1);
    const cursor = JSON.stringify({
      ...checkpoint,
      complete,
      after: !complete && last ? { at: cursorTime(last.get('createdAt')), id: last.id } : null,
    });
    tx.set(ref, encodeRecord({ name, cursor, updatedAt: now }));
    return { examined: batch.length, indexed, complete };
  });
}
