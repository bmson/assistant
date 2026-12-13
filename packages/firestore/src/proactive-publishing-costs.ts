import {
  briefingCostMessageReadLimit,
  briefingCostPublication,
  briefingCostReadLimit,
  eveningNoModelDispatchEvidence,
  type ProactiveCostPublication,
  pulseDeliveryWindowStart,
  type ReadBriefingCostPublications,
  type Records,
  savedWeeklyReviewEvidence,
  weeklyRenewalReceiptName,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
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
              'createdAt',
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
            if (task.id !== message.taskId || task.agentId !== agentId) return null;
            const weekly = savedWeeklyReviewEvidence(message.parts, task);
            if (weekly && message.createdAt instanceof Date) {
              const names = weekly.renewalKeys.map((key) => weeklyRenewalReceiptName(agentId, key));
              const receipts = names.length
                ? await tx.getAll(...names.map((name) => store.doc('maintenanceCursors', name)))
                : [];
              const cardKeys = weekly.renewalKeys.filter((_, index) => {
                const receipt = receipts[index];
                const cursor = decodeRecord<Records['maintenanceCursors'] | undefined>(
                  receipt?.data(),
                );
                return (
                  cursor?.name === names[index] &&
                  cursor?.cursor === message.id &&
                  cursor.updatedAt instanceof Date &&
                  +cursor.updatedAt === +message.createdAt
                );
              });
              return readFirestorePublicationCosts(tx, store, {
                kind: weekly.kind,
                publicationKey: weekly.publicationKey,
                messageId: message.id,
                taskId: task.id,
                cardKeys,
                canonicalPublication: true,
                noModelDispatch: true,
                taskDone: task.status === 'done',
              });
            }
            const publication = briefingCostPublication(message, task, agentId);
            if (!publication) return null;
            const eveningEvidence =
              publication.kind === 'evening-look-ahead'
                ? eveningNoModelDispatchEvidence(message.parts, task.id, task.externalEventId)
                : 'missing';
            const costPublication = {
              ...publication,
              noModelDispatch: publication.noModelDispatch || eveningEvidence === 'verified',
            };
            return eveningEvidence === 'conflicting'
              ? {
                  ...costPublication,
                  costEvidenceUnavailable: true as const,
                  events: [],
                  attempts: [],
                }
              : readFirestorePublicationCosts(tx, store, costPublication);
          }),
        );
        return result.filter((entry) => entry !== null);
      },
      { readOnly: true },
    );
}

export async function readFirestorePublicationCosts<
  T extends Omit<ProactiveCostPublication, 'events' | 'attempts'>,
>(tx: Transaction, store: InstallationStore, publication: T) {
  const [events, attempts, calls] = await Promise.all([
    tx.get(
      store
        .collection('costEvents')
        .where('taskId', '==', publication.taskId)
        .limit(briefingCostReadLimit + 1),
    ),
    tx.get(
      store
        .collection('costReservations')
        .where('taskId', '==', publication.taskId)
        .limit(briefingCostReadLimit + 1),
    ),
    publication.noModelDispatch
      ? tx.get(
          store
            .collection('modelCalls')
            .where('taskId', '==', publication.taskId)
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
  if (events.size > briefingCostReadLimit || attempts.size > briefingCostReadLimit)
    return unavailable;
  try {
    return {
      ...publication,
      ...(calls && !calls.empty ? { modelCallObserved: true as const } : {}),
      events: events.docs.flatMap((doc) => {
        const row = decodeRecord<Records['costEvents']>(doc.data());
        if (
          row.taskId !== publication.taskId ||
          typeof row.id !== 'string' ||
          doc.id !== documentKey(row.id)
        )
          throw new Error('Invalid publishing cost event identity');
        return row.source === 'model' ? [row] : [];
      }),
      attempts: attempts.docs.flatMap((doc) => {
        const row = decodeRecord<Records['costReservations']>(doc.data());
        if (
          row.taskId !== publication.taskId ||
          typeof row.id !== 'string' ||
          doc.id !== documentKey(row.id)
        )
          throw new Error('Invalid publishing cost reservation identity');
        return row.source === 'model' && row.reservationKind !== 'escrow' ? [row] : [];
      }),
    };
  } catch {
    return unavailable;
  }
}
