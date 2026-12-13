import {
  briefingCostMessageReadLimit,
  briefingCostReadLimit,
  emailObserverSourceId,
  emailObserverWorkId,
  generatedMailCardDeliveryKey,
  generatedMailCardPublication,
  notificationDashboardMessageId,
  notificationOutboxDeliveryKey,
  notificationOutboxLegId,
  pulseDeliveryWindowStart,
  type ReadGeneratedMailCardDismissals,
  type Records,
  readGeneratedMailCardNoticePart,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { firestoreEmailIngestId } from './email-ingest-id.js';
import { assertPrivacyErasureGenerationInTransaction } from './privacy-erasure.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

/** Read only the identity and visibility of the exact admitted source. */
export async function generatedMailCardSourceIsCurrent(
  tx: Transaction,
  store: InstallationStore,
  work: Records['emailObserverWork'],
  sourceId: string,
) {
  if (
    work.observerKey !== 'google.email-card' ||
    work.observerVersion !== 1 ||
    work.id !== emailObserverWorkId(work.agentId, work.sourceKey, work.observerKey, 1) ||
    work.status === 'skipped_erased' ||
    (work.sourceKind !== 'message' && work.sourceKind !== 'automated_source')
  )
    return false;
  const [ingest] = await tx.getAll(
    store.doc('emailIngest', firestoreEmailIngestId(work.channelMessageId)),
    {
      fieldMask: [
        'agentId',
        'channelMessageId',
        'admittedSourceId',
        'admittedSourceKind',
        'ingestMode',
        'authenticated',
      ],
    },
  );
  if (
    ingest?.get('agentId') !== work.agentId ||
    ingest.get('channelMessageId') !== work.channelMessageId ||
    ingest.get('admittedSourceId') !== sourceId ||
    ingest.get('admittedSourceKind') !== work.sourceKind ||
    (ingest.get('ingestMode') !== 'forwarded' &&
      !(ingest.get('ingestMode') === 'direct' && ingest.get('authenticated') === true))
  )
    return false;
  if (work.sourceKind === 'automated_source') {
    if (sourceId !== emailObserverSourceId(work.agentId, work.sourceKey)) return false;
    const [source] = await tx.getAll(store.doc('emailObserverSources', sourceId), {
      fieldMask: ['id', 'agentId', 'sourceKey', 'channelMessageId', 'privacyGeneration'],
    });
    return (
      source?.get('id') === sourceId &&
      source.get('agentId') === work.agentId &&
      source.get('sourceKey') === work.sourceKey &&
      source.get('channelMessageId') === work.channelMessageId &&
      source.get('privacyGeneration') === work.privacyGeneration
    );
  }
  const [channel, source] = await tx.getAll(
    store.doc('messageChannelIds', work.channelMessageId),
    store.doc('messages', sourceId),
    { fieldMask: ['messageId', 'conversationId', 'id', 'hiddenAt', 'channelMessageId'] },
  );
  const sourceChatId = source?.get('conversationId');
  if (
    typeof sourceChatId !== 'string' ||
    !sourceChatId ||
    channel?.get('messageId') !== sourceId ||
    channel.get('conversationId') !== sourceChatId ||
    source?.get('id') !== sourceId ||
    source.get('hiddenAt') != null ||
    source.get('channelMessageId') !== work.channelMessageId
  )
    return false;
  const chat = await tx.get(store.doc('conversations', sourceChatId));
  return chat.get('id') === sourceChatId && chat.get('agentId') === work.agentId;
}

export function firestoreGeneratedMailCardDismissals(
  store: InstallationStore,
): ReadGeneratedMailCardDismissals {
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
              'channelMessageId',
              'createdAt',
              'role',
              'origin',
              'hiddenAt',
              'parts',
            )
            .limit(briefingCostMessageReadLimit + 1),
        );
        if (snapshot.size > briefingCostMessageReadLimit)
          throw new Error('Generated mail card message read exceeded its bound');
        const candidates = snapshot.docs.flatMap((doc) => {
          const row = decodeRecord<Records['messages']>(doc.data());
          if (
            typeof row.id !== 'string' ||
            doc.id !== documentKey(row.id) ||
            !row.conversationId ||
            !row.channelMessageId?.startsWith('notification:') ||
            row.role !== 'assistant' ||
            row.origin !== 'assistant' ||
            row.hiddenAt != null ||
            !(row.createdAt instanceof Date)
          )
            return [];
          const part = readGeneratedMailCardNoticePart(row.parts);
          return part ? [{ message: row, ...part.data }] : [];
        });
        if (candidates.length > briefingCostReadLimit)
          throw new Error('Generated mail card publication read exceeded its bound');
        const results = await Promise.all(
          candidates.map(async ({ message, cardId, revisionId }) => {
            const [card, chat, revision] = await tx.getAll(
              store.doc('generatedCards', cardId),
              store.doc('conversations', message.conversationId),
              store.doc('generatedCardRevisions', revisionId),
            );
            const publication = generatedMailCardPublication.safeParse(
              decodeRecord(card?.get('emailPublication')),
            );
            if (
              !publication.success ||
              card?.get('id') !== cardId ||
              card.get('agentId') !== agentId ||
              publication.data.firstRevisionId !== revisionId ||
              revision?.get('id') !== revisionId ||
              revision.get('cardId') !== cardId ||
              revision.get('version') !== 1 ||
              chat?.get('id') !== message.conversationId ||
              chat.get('agentId') !== agentId ||
              chat.get('channel') !== 'chat'
            )
              return null;
            const { observerWorkId, sourceId, firstDismissal } = publication.data;
            const key = notificationOutboxDeliveryKey(
              agentId,
              generatedMailCardDeliveryKey(agentId, sourceId),
            );
            const channelId = notificationDashboardMessageId(agentId, key, 'dashboard');
            if (message.channelMessageId !== channelId) return null;
            const outboxId = notificationOutboxLegId(agentId, key, 'dashboard');
            const [channel, outbox, workDoc] = await tx.getAll(
              store.doc('messageChannelIds', channelId),
              store.doc('notificationOutbox', outboxId),
              store.doc('emailObserverWork', observerWorkId),
            );
            const work = decodeRecord<Records['emailObserverWork'] | undefined>(workDoc?.data());
            const sentPart = readGeneratedMailCardNoticePart(outbox?.get('payload')?.extraParts);
            if (
              channel?.get('messageId') !== message.id ||
              channel.get('conversationId') !== message.conversationId ||
              outbox?.get('id') !== outboxId ||
              outbox.get('agentId') !== agentId ||
              outbox.get('deliveryKey') !== key ||
              outbox.get('producerWorkId') !== observerWorkId ||
              outbox.get('adapter') !== 'dashboard' ||
              outbox.get('legKey') !== 'dashboard' ||
              outbox.get('destination')?.conversationId !== message.conversationId ||
              sentPart?.data.cardId !== cardId ||
              sentPart.data.revisionId !== revisionId ||
              !work ||
              work.id !== observerWorkId ||
              work.agentId !== agentId ||
              (outbox.get('producerPrivacyGeneration') ?? null) !== work.privacyGeneration
            )
              return null;
            try {
              await assertPrivacyErasureGenerationInTransaction(
                tx,
                store,
                agentId,
                work.privacyGeneration,
              );
            } catch {
              return null;
            }
            if (!(await generatedMailCardSourceIsCurrent(tx, store, work, sourceId))) return null;
            if (
              !firstDismissal ||
              firstDismissal.dismissedAt < message.createdAt ||
              firstDismissal.dismissedAt >= asOf
            )
              return { cardId, dismissed: false };
            const dismissedRevision = await tx.get(
              store.doc('generatedCardRevisions', firstDismissal.revisionId),
            );
            return {
              cardId,
              dismissed:
                dismissedRevision.get('id') === firstDismissal.revisionId &&
                dismissedRevision.get('cardId') === cardId,
            };
          }),
        );
        const distinct = new Map(
          results.flatMap((result) => (result ? [[result.cardId, result.dismissed] as const] : [])),
        );
        return {
          eligible: distinct.size,
          dismissed: [...distinct.values()].filter(Boolean).length,
        };
      },
      { readOnly: true },
    );
}
