import {
  briefingCostMessageReadLimit,
  briefingCostPublication,
  briefingCostReadLimit,
  eveningNoModelDispatchEvidence,
  pulseDeliveryWindowStart,
  type ReadBriefingCostPublications,
  type Records,
} from '@assistant/persistence';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

export function firestoreBriefingCostPublications(
  store: InstallationStore,
): ReadBriefingCostPublications {
  return (agentId, asOf) =>
    store.db.runTransaction(
      async (tx) => {
        const snapshot = await tx.get(
          store
            .collection('messages')
            .where('createdAt', '>=', pulseDeliveryWindowStart(asOf))
            .where('createdAt', '<', asOf)
            .select(
              'id',
              'conversationId',
              'taskId',
              'role',
              'origin',
              'parts',
              'hiddenAt',
              'channelMessageId',
            )
            .limit(briefingCostMessageReadLimit + 1),
        );
        if (snapshot.size > briefingCostMessageReadLimit)
          throw new Error('Briefing message read exceeded its bound');

        const candidates = snapshot.docs.flatMap((doc) => {
          const row = decodeRecord<Records['messages']>(doc.data());
          return typeof row.id === 'string' &&
            doc.id === documentKey(row.id) &&
            row.role === 'assistant' &&
            row.origin === 'assistant' &&
            !row.hiddenAt &&
            row.taskId &&
            row.conversationId &&
            Array.isArray(row.parts) &&
            (row.id.startsWith('evening-look-ahead:combined:') ||
              row.channelMessageId?.startsWith('evening-look-ahead:combined:') ||
              row.parts.some(
                (part) => part?.type === 'data-card' && part.data?.kind === 'briefing',
              ))
            ? [{ ...row, taskId: row.taskId }]
            : [];
        });
        if (candidates.length > briefingCostReadLimit)
          throw new Error('Briefing publication read exceeded its bound');

        const result = await Promise.all(
          candidates.map(async (message) => {
            const [chat, taskDoc] = await tx.getAll(
              store.doc('conversations', message.conversationId),
              store.doc('tasks', message.taskId),
            );
            if (
              chat?.get('agentId') !== agentId ||
              chat?.get('channel') !== 'chat' ||
              chat?.get('id') !== message.conversationId ||
              !taskDoc?.exists
            )
              return null;
            const task = decodeRecord<Records['tasks']>(taskDoc.data());
            const publication =
              task.id === message.taskId ? briefingCostPublication(message, task, agentId) : null;
            if (!publication) return null;
            const eveningEvidence =
              publication.kind === 'evening-look-ahead'
                ? eveningNoModelDispatchEvidence(message.parts, task.id, task.externalEventId)
                : 'missing';
            const [events, attempts, calls] = await Promise.all([
              tx.get(
                store
                  .collection('costEvents')
                  .where('taskId', '==', task.id)
                  .limit(briefingCostReadLimit + 1),
              ),
              tx.get(
                store
                  .collection('costReservations')
                  .where('taskId', '==', task.id)
                  .limit(briefingCostReadLimit + 1),
              ),
              eveningEvidence === 'verified'
                ? tx.get(
                    store
                      .collection('modelCalls')
                      .where('taskId', '==', task.id)
                      .select('id')
                      .limit(1),
                  )
                : undefined,
            ]);
            const unavailable = {
              ...publication,
              costEvidenceUnavailable: true as const,
              events: [],
              attempts: [],
            };
            if (
              eveningEvidence === 'conflicting' ||
              events.size > briefingCostReadLimit ||
              attempts.size > briefingCostReadLimit
            )
              return unavailable;
            try {
              return {
                ...publication,
                noModelDispatch: publication.noModelDispatch || eveningEvidence === 'verified',
                ...(calls && !calls.empty ? { modelCallObserved: true as const } : {}),
                events: events.docs.flatMap((doc) => {
                  const row = decodeRecord<Records['costEvents']>(doc.data());
                  if (
                    row.taskId !== task.id ||
                    typeof row.id !== 'string' ||
                    doc.id !== documentKey(row.id)
                  )
                    throw new Error('Invalid Briefing cost event identity');
                  return row.source === 'model' ? [row] : [];
                }),
                attempts: attempts.docs.flatMap((doc) => {
                  const row = decodeRecord<Records['costReservations']>(doc.data());
                  if (
                    row.taskId !== task.id ||
                    typeof row.id !== 'string' ||
                    doc.id !== documentKey(row.id)
                  )
                    throw new Error('Invalid Briefing cost reservation identity');
                  return row.source === 'model' && row.reservationKind !== 'escrow' ? [row] : [];
                }),
              };
            } catch {
              return unavailable;
            }
          }),
        );
        return result.filter((entry) => entry !== null);
      },
      { readOnly: true },
    );
}
