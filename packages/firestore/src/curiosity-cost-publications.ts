import {
  briefingCostReadLimit,
  curiosityPublicationKind,
  type ProactiveCostPublication,
  pulseDeliveryWindowStart,
  type Records,
} from '@assistant/persistence';
import { readFirestorePublicationCosts } from './proactive-publishing-costs.js';
import { firestoreCuriosityPublications } from './pulse-deliveries.js';
import { decodeRecord, type InstallationStore } from './store.js';

function isScheduledCuriosity(task: Records['tasks'], agentId: string) {
  const trigger = task.trigger as {
    source?: unknown;
    externalEventId?: unknown;
    payload?: { job?: unknown; scheduleId?: unknown; occurrenceId?: unknown };
  } | null;
  const payload = trigger?.payload;
  return (
    task.agentId === agentId &&
    task.type === 'scheduled' &&
    task.trust === 'assistant' &&
    !task.parentTaskId &&
    trigger?.source === 'schedule' &&
    payload?.job === 'graph.curiosity' &&
    typeof payload.scheduleId === 'string' &&
    !!payload.scheduleId &&
    !!task.externalEventId &&
    task.externalEventId.startsWith(`schedule:${payload.scheduleId}:`) &&
    task.externalEventId === trigger.externalEventId &&
    task.externalEventId === payload.occurrenceId
  );
}

export async function firestoreCuriosityCostPublications(
  store: InstallationStore,
  agentId: string,
  asOf: Date,
): Promise<ProactiveCostPublication[]> {
  return store.db.runTransaction(
    async (tx) => {
      const saved = await firestoreCuriosityPublications(
        tx,
        store,
        agentId,
        pulseDeliveryWindowStart(asOf),
        asOf,
      );
      if (saved.length > briefingCostReadLimit)
        throw new Error('Curiosity cost publication read exceeded its bound');
      const publications = await Promise.all(
        saved.map(async ({ momentKey, messageId, taskId, noModelDispatchTaskId }) => {
          if (!taskId) return null;
          const snapshot = await tx.get(store.doc('tasks', taskId));
          if (!snapshot.exists) return null;
          const task = decodeRecord<Records['tasks']>(snapshot.data());
          if (task.id !== taskId || !isScheduledCuriosity(task, agentId)) return null;
          const publication: Omit<ProactiveCostPublication, 'events' | 'attempts'> = {
            kind: curiosityPublicationKind,
            publicationKey: momentKey,
            messageId,
            taskId,
            cardKeys: [],
            canonicalPublication: true,
            taskDone: task.status === 'done',
            noModelDispatch: noModelDispatchTaskId === taskId,
          };
          if (noModelDispatchTaskId !== undefined && noModelDispatchTaskId !== taskId)
            return {
              ...publication,
              costEvidenceUnavailable: true as const,
              events: [],
              attempts: [],
            };
          return readFirestorePublicationCosts(tx, store, publication);
        }),
      );
      return publications.filter((publication) => publication !== null);
    },
    { readOnly: true },
  );
}
