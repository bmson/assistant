import {
  type EveningActivityEvidence,
  eveningActivityEvidence,
  hasEveningCommitmentCheck,
  pulseDeliveryReadLimit,
  pulseDeliveryWindowStart,
  type Records,
} from '@assistant/persistence';
import { privacyErasureGeneration } from './privacy-erasure.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

export async function readFirestoreEveningActivity(
  store: InstallationStore,
  agentId: string,
  asOf: Date,
) {
  const start = pulseDeliveryWindowStart(asOf);
  return store.db.runTransaction(
    async (tx) => {
      const privacyGeneration = privacyErasureGeneration(
        await tx.get(store.doc('privacyErasureJobs', agentId)),
        agentId,
      );
      const snapshot = await tx.get(
        store
          .collection('tasks')
          .where('agentId', '==', agentId)
          .where('status', '==', 'done')
          .where('updatedAt', '>=', start)
          .where('updatedAt', '<', asOf)
          .select(
            'id',
            'agentId',
            'type',
            'trust',
            'trigger',
            'parentTaskId',
            'externalEventId',
            'eveningActivity',
          )
          .limit(pulseDeliveryReadLimit + 1),
      );
      if (snapshot.size > pulseDeliveryReadLimit)
        throw new Error('Evening activity read exceeded its bound');

      const byNight = new Map<
        string,
        Array<{ taskId: string; activity: EveningActivityEvidence }>
      >();
      for (const doc of snapshot.docs) {
        const task = decodeRecord<Records['tasks'] & { eveningActivity?: unknown }>(doc.data());
        if (
          !task.id ||
          doc.id !== documentKey(task.id) ||
          task.agentId !== agentId ||
          task.eveningActivity === undefined ||
          !hasEveningCommitmentCheck(task)
        )
          continue;
        const activity = eveningActivityEvidence.parse(task.eveningActivity);
        if (
          activity.privacyGeneration !== privacyGeneration ||
          activity.recordedAt < start ||
          activity.recordedAt >= asOf
        )
          continue;
        const key = `evening-look-ahead:combined:${agentId}:${activity.targetDay}`;
        const evaluations = byNight.get(key) ?? [];
        evaluations.push({ taskId: task.id, activity });
        byNight.set(key, evaluations);
      }
      if (!byNight.size) return [];
      const notices = await tx.getAll(
        ...[...byNight.keys()].map((key) => store.doc('messages', key)),
      );
      const results = await Promise.all(
        [...byNight.entries()].map(async ([key, evaluations], index) => {
          const notice = notices[index];
          if (!notice?.exists) {
            // An older hold must not replace an evaluation whose saved Chat message was removed.
            if (evaluations.some(({ activity }) => activity.outcome === 'saved')) return null;
            return (
              evaluations.sort(
                (a, b) =>
                  +b.activity.recordedAt - +a.activity.recordedAt ||
                  a.taskId.localeCompare(b.taskId),
              )[0]?.activity ?? null
            );
          }
          const message = decodeRecord<Records['messages']>(notice.data());
          if (
            message.id !== key ||
            message.hiddenAt != null ||
            message.role !== 'assistant' ||
            message.origin !== 'assistant' ||
            !message.conversationId
          )
            return null;
          const exact = evaluations.find(
            ({ taskId, activity }) => taskId === message.taskId && activity.outcome === 'saved',
          );
          if (!exact) return null;
          const conversation = await tx.get(store.doc('conversations', message.conversationId));
          return conversation.get('id') === message.conversationId &&
            conversation.get('agentId') === agentId &&
            conversation.get('channel') === 'chat'
            ? exact.activity
            : null;
        }),
      );
      return results.filter((entry) => entry !== null);
    },
    { readOnly: true },
  );
}
