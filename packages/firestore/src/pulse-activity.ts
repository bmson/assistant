import {
  hasLeaveByNoModelDispatchWitness,
  isPulseRatingCard,
  isScheduledPulseActivityTask,
  leaveTripActivity,
  momentReceiptId,
  type PulseActivityEvidence,
  pulseActivityEvidence,
  pulseDeliveryReadLimit,
  pulseDeliveryWindowStart,
  pulseNoticeMessageId,
  type Records,
} from '@assistant/persistence';
import { privacyErasureGeneration } from './privacy-erasure.js';
import { savedOwnedChatNotice } from './pulse-deliveries.js';
import {
  decodeRecord,
  documentKey,
  type InstallationStore,
  proactiveMomentDocumentId,
} from './store.js';

function readLeaveTripActivity(store: InstallationStore, agentId: string, asOf: Date) {
  return store.db.runTransaction(
    async (tx): Promise<PulseActivityEvidence[]> => {
      const row = await tx.get(store.doc('leaveTrips', agentId));
      if (row.get('agentId') !== agentId) return [];
      const raw = row.get('leaveTripActivity');
      if (raw === undefined) return [];
      const history = leaveTripActivity.parse(raw);
      const erasure = await tx.get(store.doc('privacyErasureJobs', agentId));
      if (history.generation !== privacyErasureGeneration(erasure, agentId)) return [];
      const start = +pulseDeliveryWindowStart(asOf);
      if (history.truncatedThroughMs !== null && history.truncatedThroughMs >= start)
        throw new Error('Leave-by Activity history exceeded its bound');

      const results = await Promise.all(
        history.entries.map(async ({ momentKey, recordedAtMs, disposition }) => {
          if (recordedAtMs < start || recordedAtMs >= +asOf) return null;
          const recordedAt = new Date(recordedAtMs);
          const candidate = { key: momentReceiptId(agentId, momentKey), kind: 'leave-by' };
          if (disposition !== 'saved')
            return {
              version: 1 as const,
              recordedAt,
              candidates: [{ ...candidate, hold: disposition }],
            };

          const momentId = proactiveMomentDocumentId(agentId, momentKey);
          const ledger = await tx.get(store.doc('proactiveMoments', momentId));
          if (
            ledger.get('id') !== momentId ||
            ledger.get('agentId') !== agentId ||
            ledger.get('kind') !== 'leave-by' ||
            ledger.get('momentKey') !== momentKey ||
            ledger.get('deliveredAt')?.toMillis?.() !== recordedAtMs
          )
            return null;
          const notice = await savedOwnedChatNotice(
            tx,
            store,
            pulseNoticeMessageId(agentId, momentKey),
            agentId,
          );
          if (
            !notice ||
            notice.taskId ||
            +notice.createdAt !== recordedAtMs ||
            !isPulseRatingCard(notice.parts, momentKey, 'leave-by') ||
            !hasLeaveByNoModelDispatchWitness(notice.parts, momentKey, recordedAt)
          )
            return null;
          return {
            version: 1 as const,
            recordedAt,
            candidates: [{ ...candidate, hold: null, outcome: 'saved' as const }],
          };
        }),
      );
      return results.filter((evidence) => evidence !== null);
    },
    { readOnly: true },
  );
}

export async function readFirestorePulseActivity(
  store: InstallationStore,
  agentId: string,
  asOf: Date,
) {
  const rows = await store
    .collection('tasks')
    .where('agentId', '==', agentId)
    .where('pulseActivity.recordedAt', '>=', pulseDeliveryWindowStart(asOf))
    .where('pulseActivity.recordedAt', '<', asOf)
    .orderBy('pulseActivity.recordedAt')
    .select(
      'id',
      'agentId',
      'type',
      'status',
      'trust',
      'trigger',
      'parentTaskId',
      'externalEventId',
      'pulseActivity',
    )
    .limit(pulseDeliveryReadLimit + 1)
    .get();
  if (rows.size > pulseDeliveryReadLimit) throw new Error('Pulse activity read exceeded its bound');
  const scheduled = rows.docs.flatMap((doc) => {
    const task = decodeRecord<Records['tasks'] & { pulseActivity?: unknown }>(doc.data());
    if (
      !task.id ||
      doc.id !== documentKey(task.id) ||
      task.agentId !== agentId ||
      task.status !== 'done' ||
      !isScheduledPulseActivityTask(task)
    )
      return [];
    return [pulseActivityEvidence.parse(task.pulseActivity)];
  });
  return [...scheduled, ...(await readLeaveTripActivity(store, agentId, asOf))];
}
