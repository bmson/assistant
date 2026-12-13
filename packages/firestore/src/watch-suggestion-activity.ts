import {
  emailObserverSourceId,
  type PublicationModelCostEvidence,
  pulseDeliveryReadLimit,
  pulseDeliveryWindowStart,
  type Records,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { firestoreEmailIngestId } from './email-ingest-id.js';
import { privacyErasureGeneration } from './privacy-erasure.js';
import { readFirestorePublicationCosts } from './proactive-publishing-costs.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';
import { suggestionIdFor } from './suggestions.js';
import { exactWatchActivityEffect } from './watch-activity.js';
import { fireEffectDocumentId, sourceEventId } from './watches.js';

type Fire = Records['watchFires'];

export interface WatchSuggestionObservation {
  delivered: boolean;
  dismissed: boolean;
  cost: PublicationModelCostEvidence | null;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value, 'utf8') <= 1000;
}

/** Durable watches use a saved source ID. Earlier watches used the provider key. */
async function currentWatchEmail(
  tx: Transaction,
  store: InstallationStore,
  fire: Fire,
  generation: string | null,
) {
  const sourceId = sourceEventId(fire.triggerRef);
  const [message, automated] = await tx.getAll(
    store.doc('messages', sourceId),
    store.doc('emailObserverSources', sourceId),
    { fieldMask: ['id', 'channelMessageId'] },
  );
  const channels = [
    ...new Set(
      [message, automated].flatMap((source) => {
        const key = source?.get('channelMessageId');
        return source?.get('id') === sourceId && validId(key) && key.startsWith('gmail:')
          ? [key]
          : [];
      }),
    ),
  ];
  if (channels.length > 1) return false;
  const channel = channels[0] ?? fire.triggerRef;
  const ingestId = firestoreEmailIngestId(channel);
  const [ingest] = await tx.getAll(store.doc('emailIngest', ingestId), {
    fieldMask: [
      'id',
      'agentId',
      'channelMessageId',
      'ingestMode',
      'authenticated',
      'admittedSourceId',
      'admittedSourceKind',
    ],
  });
  const admitted = ingest?.get('admittedSourceId');
  if (
    ingest?.get('id') !== ingestId ||
    ingest.get('agentId') !== fire.agentId ||
    ingest.get('channelMessageId') !== channel ||
    ingest.get('ingestMode') !== 'direct' ||
    ingest.get('authenticated') !== true ||
    !validId(admitted) ||
    (channels.length > 0 && admitted !== sourceId)
  )
    return false;
  if (ingest.get('admittedSourceKind') === 'automated_source') {
    if (admitted !== emailObserverSourceId(fire.agentId, channel)) return false;
    const [source] = await tx.getAll(store.doc('emailObserverSources', admitted), {
      fieldMask: ['id', 'agentId', 'sourceKey', 'channelMessageId', 'privacyGeneration'],
    });
    return (
      source?.get('id') === admitted &&
      source.get('agentId') === fire.agentId &&
      source.get('sourceKey') === channel &&
      source.get('channelMessageId') === channel &&
      source.get('privacyGeneration') === generation
    );
  }
  if (ingest.get('admittedSourceKind') !== 'message') return false;
  const [lookup, source] = await tx.getAll(
    store.doc('messageChannelIds', channel),
    store.doc('messages', admitted),
    { fieldMask: ['id', 'channelMessageId', 'conversationId', 'messageId', 'hiddenAt'] },
  );
  const conversationId = source?.get('conversationId');
  if (
    !validId(conversationId) ||
    source?.get('id') !== admitted ||
    source.get('channelMessageId') !== channel ||
    source.get('hiddenAt') != null ||
    lookup?.get('messageId') !== admitted ||
    lookup.get('conversationId') !== conversationId
  )
    return false;
  const chat = await tx.get(store.doc('conversations', conversationId));
  return chat.get('id') === conversationId && chat.get('agentId') === fire.agentId;
}

async function composeCost(
  tx: Transaction,
  store: InstallationStore,
  fire: Fire,
  taskId: string | null,
  asOf: Date,
) {
  if (!validId(taskId)) return null;
  const [task, enqueue] = await tx.getAll(
    store.doc('tasks', taskId),
    store.doc('watchFireEffects', fireEffectDocumentId(fire.id, 'suggestion_enqueue')),
  );
  const admission = exactWatchActivityEffect(enqueue, fire, 'suggestion_enqueue', asOf);
  const externalEventId = `watch-suggest:${fire.watchId}:${sourceEventId(fire.triggerRef)}`;
  const result = admission?.result as { externalEventId?: unknown } | null;
  const trigger = task?.get('trigger') as {
    source?: unknown;
    externalEventId?: unknown;
    payload?: { job?: unknown; watchId?: unknown; triggerRef?: unknown };
  } | null;
  if (
    admission?.status !== 'delivered' ||
    result?.externalEventId !== externalEventId ||
    task?.get('id') !== taskId ||
    task.get('agentId') !== fire.agentId ||
    task.get('type') !== 'adhoc' ||
    task.get('trust') !== 'assistant' ||
    task.get('parentTaskId') != null ||
    task.get('externalEventId') !== externalEventId ||
    task.get('status') !== 'done' ||
    trigger?.source !== 'internal' ||
    trigger.externalEventId !== externalEventId ||
    trigger.payload?.job !== 'watch.suggest' ||
    trigger.payload.watchId !== fire.watchId ||
    trigger.payload.triggerRef !== fire.triggerRef
  )
    return null;
  return readFirestorePublicationCosts(tx, store, {
    taskId,
    taskDone: true,
    noModelDispatch: false,
  });
}

async function savedWatchSuggestion(
  tx: Transaction,
  store: InstallationStore,
  fire: Fire,
  suggestion: Records['suggestions'],
  asOf: Date,
) {
  const conversationId = suggestion.conversationId;
  if (!validId(conversationId)) return null;
  const channel = `watch-suggest:${fire.id}`;
  const [effect, lookup, chat] = await tx.getAll(
    store.doc('watchFireEffects', fireEffectDocumentId(fire.id, 'suggestion_message')),
    store.doc('messageChannelIds', channel),
    store.doc('conversations', conversationId),
  );
  const delivery = exactWatchActivityEffect(effect, fire, 'suggestion_message', asOf);
  const payload = delivery?.payload as {
    conversationId?: unknown;
    channelMessageId?: unknown;
    suggestionId?: unknown;
    text?: unknown;
  } | null;
  const result = delivery?.result as { channelMessageId?: unknown } | null;
  const messageId = lookup?.get('messageId');
  if (
    !delivery ||
    payload?.conversationId !== conversationId ||
    payload.channelMessageId !== channel ||
    payload.suggestionId !== suggestion.id ||
    typeof payload.text !== 'string' ||
    (delivery.status === 'delivered' && result?.channelMessageId !== channel) ||
    !validId(messageId) ||
    lookup?.get('conversationId') !== conversationId ||
    chat?.get('id') !== conversationId ||
    chat.get('agentId') !== fire.agentId ||
    chat.get('channel') !== 'chat'
  )
    return null;
  const snapshot = await tx.get(store.doc('messages', messageId));
  const message = decodeRecord<Records['messages'] | undefined>(snapshot.data());
  if (
    !message ||
    message.id !== messageId ||
    message.conversationId !== conversationId ||
    message.channelMessageId !== channel ||
    message.role !== 'assistant' ||
    message.origin !== 'assistant' ||
    message.hiddenAt != null ||
    message.text !== payload.text ||
    !(message.createdAt instanceof Date) ||
    message.createdAt < suggestion.createdAt ||
    message.createdAt >= asOf ||
    !Array.isArray(message.parts)
  )
    return null;
  const parts = message.parts.filter((part) => part?.type === 'suggestion');
  return parts.length === 1 &&
    parts[0]?.suggestionId === suggestion.id &&
    parts[0]?.summary === suggestion.summary &&
    parts[0]?.proposedAction === suggestion.proposedAction
    ? message
    : null;
}

export async function readFirestoreWatchSuggestionActivity(
  store: InstallationStore,
  agentId: string,
  asOf: Date,
): Promise<WatchSuggestionObservation[]> {
  return store.db.runTransaction(
    async (tx) => {
      const generation = privacyErasureGeneration(
        await tx.get(store.doc('privacyErasureJobs', agentId)),
        agentId,
      );
      const snapshot = await tx.get(
        store
          .collection('watchFires')
          .where('agentId', '==', agentId)
          .where('createdAt', '>=', pulseDeliveryWindowStart(asOf))
          .where('createdAt', '<', asOf)
          .select('id', 'agentId', 'watchId', 'triggerRef', 'createdAt')
          .limit(pulseDeliveryReadLimit + 1),
      );
      if (snapshot.size > pulseDeliveryReadLimit)
        throw new Error('Watch suggestion activity read exceeded its bound');
      const firesBySource = new Map<string, Fire | null>();
      for (const doc of snapshot.docs) {
        const fire = decodeRecord<Fire>(doc.data());
        if (
          !validId(fire.id) ||
          doc.id !== documentKey(fire.id) ||
          fire.agentId !== agentId ||
          !validId(fire.watchId) ||
          !validId(fire.triggerRef) ||
          !fire.triggerRef.startsWith('gmail:') ||
          !sourceEventId(fire.triggerRef) ||
          !(fire.createdAt instanceof Date)
        )
          continue;
        const sourceRef = `watch:${fire.watchId}:${fire.triggerRef}`;
        firesBySource.set(sourceRef, firesBySource.has(sourceRef) ? null : fire);
      }
      const rows = await Promise.all(
        [...firesBySource].map(async ([sourceRef, fire]) => {
          if (!fire) return null;
          const id = suggestionIdFor(agentId, sourceRef);
          const [watch, record] = await tx.getAll(
            store.doc('watches', fire.watchId),
            store.doc('suggestions', id),
          );
          const suggestion = decodeRecord<Records['suggestions'] | undefined>(record?.data());
          if (
            watch?.get('id') !== fire.watchId ||
            watch.get('agentId') !== agentId ||
            watch.get('kind') !== 'email' ||
            watch.get('tier') !== 'suggest' ||
            !suggestion ||
            suggestion.id !== id ||
            suggestion.agentId !== agentId ||
            suggestion.origin !== 'watch' ||
            suggestion.sourceRef !== sourceRef ||
            !(suggestion.createdAt instanceof Date) ||
            suggestion.createdAt < fire.createdAt ||
            suggestion.createdAt >= asOf ||
            !(await currentWatchEmail(tx, store, fire, generation))
          )
            return null;
          const message = await savedWatchSuggestion(tx, store, fire, suggestion, asOf);
          return {
            delivered: message !== null,
            dismissed:
              !!message &&
              suggestion.status === 'dismissed' &&
              suggestion.updatedAt instanceof Date &&
              suggestion.updatedAt >= message.createdAt &&
              suggestion.updatedAt < asOf,
            cost: message ? await composeCost(tx, store, fire, message.taskId, asOf) : null,
          } satisfies WatchSuggestionObservation;
        }),
      );
      return rows.filter((row) => row !== null);
    },
    { readOnly: true },
  );
}
