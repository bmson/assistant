import { createHash } from 'node:crypto';
import {
  briefingCostMessageReadLimit,
  briefingCostReadLimit,
  matchesApplicationConfirmationNoticeLineage,
  type ProactiveCostPublication,
  pulseDeliveryWindowStart,
  type Records,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { firestoreEmailIngestId } from './email-ingest-id.js';
import { privacyErasureGeneration } from './privacy-erasure.js';
import { readFirestorePublicationCosts } from './proactive-publishing-costs.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

const resultChannel =
  /^application-confirmation-notice:([^:]+):(updated|partially_updated|update_unknown|update_failed)$/;

async function exactConfirmationSourceIsVisible(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  channelMessageId: string,
) {
  const [ingest, pointer] = await tx.getAll(
    store.doc('emailIngest', firestoreEmailIngestId(channelMessageId)),
    store.doc('messageChannelIds', channelMessageId),
    {
      fieldMask: [
        'agentId',
        'channelMessageId',
        'admittedSourceId',
        'admittedSourceKind',
        'ingestMode',
        'authenticated',
        'conversationId',
        'messageId',
      ],
    },
  );
  const sourceId: unknown = ingest?.get('admittedSourceId');
  const conversationId: unknown = ingest?.get('conversationId');
  if (
    ingest?.get('agentId') !== agentId ||
    ingest.get('channelMessageId') !== channelMessageId ||
    ingest.get('admittedSourceKind') !== 'message' ||
    ingest.get('ingestMode') !== 'direct' ||
    ingest.get('authenticated') !== true ||
    typeof sourceId !== 'string' ||
    !sourceId ||
    typeof conversationId !== 'string' ||
    !conversationId ||
    pointer?.get('messageId') !== sourceId ||
    pointer.get('conversationId') !== conversationId
  )
    return false;
  const [conversation, source] = await tx.getAll(
    store.doc('conversations', conversationId),
    store.doc('messages', sourceId),
    { fieldMask: ['id', 'agentId', 'conversationId', 'channelMessageId', 'role', 'hiddenAt'] },
  );
  return (
    conversation?.get('id') === conversationId &&
    conversation.get('agentId') === agentId &&
    source?.get('id') === sourceId &&
    source.get('conversationId') === conversationId &&
    source.get('channelMessageId') === channelMessageId &&
    source.get('role') === 'user' &&
    source.get('hiddenAt') === null
  );
}

export async function firestoreApplicationNoticeCostPublications(
  store: InstallationStore,
  agentId: string,
  asOf: Date,
): Promise<ProactiveCostPublication[]> {
  return store.db.runTransaction(
    async (tx) => {
      const generation = privacyErasureGeneration(
        await tx.get(store.doc('privacyErasureJobs', agentId)),
        agentId,
      );
      const messages = await tx.get(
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
            'hiddenAt',
            'channelMessageId',
          )
          .limit(briefingCostMessageReadLimit + 1),
      );
      if (messages.size > briefingCostMessageReadLimit)
        throw new Error('Application result message read exceeded its bound');
      const candidates = messages.docs.flatMap((doc) => {
        const message = decodeRecord<Records['messages']>(doc.data());
        const match =
          typeof message.channelMessageId === 'string'
            ? message.channelMessageId.match(resultChannel)
            : null;
        if (
          !match ||
          message.taskId !== match[1] ||
          !message.taskId ||
          message.role !== 'assistant' ||
          message.origin !== 'assistant' ||
          message.hiddenAt !== null ||
          !message.conversationId ||
          typeof message.id !== 'string' ||
          documentKey(message.id) !== doc.id
        )
          return [];
        return [{ message, taskId: message.taskId, channelMessageId: match[0], status: match[2] }];
      });
      if (candidates.length > briefingCostReadLimit)
        throw new Error('Application result publication read exceeded its bound');
      const publications = await Promise.all(
        candidates.map(async ({ message, taskId, channelMessageId, status }) => {
          const [conversation, pointer] = await tx.getAll(
            store.doc('conversations', message.conversationId),
            store.doc('messageChannelIds', channelMessageId),
            { fieldMask: ['id', 'agentId', 'channel', 'messageId', 'conversationId'] },
          );
          if (
            conversation?.get('id') !== message.conversationId ||
            conversation.get('agentId') !== agentId ||
            conversation.get('channel') !== 'chat' ||
            pointer?.get('messageId') !== message.id ||
            pointer.get('conversationId') !== message.conversationId
          )
            return null;
          const [taskSnapshot] = await tx.getAll(store.doc('tasks', taskId), {
            fieldMask: [
              'id',
              'agentId',
              'type',
              'trust',
              'parentTaskId',
              'conversationId',
              'externalEventId',
              'trigger.source',
              'trigger.payload.kind',
              'trigger.payload.applicationId',
              'trigger.payload.confirmationMessageId',
              'trigger.payload.producerPrivacyGeneration',
              'status',
            ],
          });
          if (!taskSnapshot?.exists) return null;
          const task = decodeRecord<Records['tasks']>(taskSnapshot.data());
          const payload = (task.trigger as { payload?: Record<string, unknown> } | null)?.payload;
          const applicationId = payload?.applicationId;
          const confirmationMessageId = payload?.confirmationMessageId;
          if (
            task.agentId !== agentId ||
            task.trust !== 'assistant' ||
            task.parentTaskId ||
            task.conversationId !== message.conversationId ||
            typeof applicationId !== 'string' ||
            !applicationId ||
            typeof confirmationMessageId !== 'string' ||
            !confirmationMessageId.startsWith('gmail:') ||
            !task.externalEventId
          )
            return null;
          const [applicationSnapshot, eventKey] = await tx.getAll(
            store.doc('applicationConfirmations', applicationId),
            store.doc(
              'taskEventKeys',
              createHash('sha256').update(task.externalEventId).digest('hex'),
            ),
            {
              fieldMask: [
                'id',
                'agentId',
                'conversationId',
                'confirmationMessageId',
                'producerPrivacyGeneration',
                'status',
                'taskId',
              ],
            },
          );
          if (!applicationSnapshot?.exists || eventKey?.get('taskId') !== taskId) return null;
          const application = decodeRecord<Records['applicationConfirmations']>(
            applicationSnapshot.data(),
          );
          if (
            application.conversationId !== message.conversationId ||
            application.status !== status ||
            !matchesApplicationConfirmationNoticeLineage(
              task,
              application,
              {
                agentId,
                taskId,
                applicationId,
                confirmationMessageId,
                producerPrivacyGeneration: generation,
              },
              { now: asOf, requireLiveTaskLease: false },
            ) ||
            !(await exactConfirmationSourceIsVisible(tx, store, agentId, confirmationMessageId))
          )
            return null;
          return readFirestorePublicationCosts(tx, store, {
            kind: 'application-confirmation-result' as const,
            publicationKey: channelMessageId,
            messageId: message.id,
            taskId,
            cardKeys: [],
            canonicalPublication: true,
            taskDone: task.status === 'done',
            noModelDispatch: false,
          });
        }),
      );
      return publications.filter((publication) => publication !== null);
    },
    { readOnly: true },
  );
}
