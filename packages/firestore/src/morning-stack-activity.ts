import {
  isScheduledMorningStackActivityTask,
  morningStackActivityEvidence,
  pulseDeliveryReadLimit,
  pulseDeliveryWindowStart,
  type Records,
} from '@assistant/persistence';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

export async function readFirestoreMorningStackActivity(
  store: InstallationStore,
  agentId: string,
  asOf: Date,
) {
  const start = pulseDeliveryWindowStart(asOf);
  const rows = await store
    .collection('tasks')
    .where('agentId', '==', agentId)
    .where('status', '==', 'done')
    .where('updatedAt', '>=', start)
    .orderBy('updatedAt', 'desc')
    .select(
      'id',
      'agentId',
      'type',
      'trust',
      'trigger',
      'parentTaskId',
      'externalEventId',
      'createdAt',
      'morningStackActivity',
    )
    .limit(pulseDeliveryReadLimit + 1)
    .get();
  if (rows.size > pulseDeliveryReadLimit)
    throw new Error('Morning Stack activity read exceeded its bound');
  return rows.docs.flatMap((doc) => {
    const task = decodeRecord<Records['tasks'] & { morningStackActivity?: unknown }>(doc.data());
    if (
      !task.id ||
      doc.id !== documentKey(task.id) ||
      task.agentId !== agentId ||
      task.morningStackActivity === undefined ||
      !isScheduledMorningStackActivityTask(task)
    )
      return [];
    const evidence = morningStackActivityEvidence.parse(task.morningStackActivity);
    return evidence.recordedAt >= start && evidence.recordedAt < asOf ? [evidence] : [];
  });
}
