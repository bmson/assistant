import {
  isScheduledPulseActivityTask,
  pulseActivityEvidence,
  pulseDeliveryReadLimit,
  pulseDeliveryWindowStart,
  type Records,
} from '@assistant/persistence';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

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
  return rows.docs.flatMap((doc) => {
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
}
