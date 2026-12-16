import {
  emailObserverSourceId,
  isPulseCardVerdict,
  type PublicationModelCostEvidence,
  type PulseCardVerdict,
  pulseDeliveryReadLimit,
  pulseDeliveryWindowStart,
  type Records,
  type SuggestionRating,
  type SuggestionRatingRepository,
  type SuggestionRatingTarget,
  type SuggestionVote,
  suggestionUuid,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { firestoreEmailIngestId } from './email-ingest-id.js';
import { privacyErasureGeneration, privacyErasureIsActive } from './privacy-erasure.js';
import { readFirestorePublicationCosts } from './proactive-publishing-costs.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';
import { suggestionIdFor } from './suggestions.js';
import { exactWatchActivityEffect } from './watch-activity.js';
import { fireEffectDocumentId, sourceEventId } from './watches.js';

type Fire = Records['watchFires'];

export interface WatchSuggestionObservation {
  delivered: boolean;
  dismissed: boolean;
  vote: PulseCardVerdict | null | 'unknown';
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
  if (chat.get('id') !== conversationId || chat.get('agentId') !== fire.agentId) return false;
  return chat.get('archivedAt') == null ? true : 'archived';
}

async function composeTask(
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
  return { taskId, archived: task.get('archivedAt') != null };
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
    watchId?: unknown;
    triggerRef?: unknown;
    summary?: unknown;
    proposedAction?: unknown;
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
  if (
    parts.length !== 1 ||
    parts[0]?.suggestionId !== suggestion.id ||
    parts[0]?.summary !== suggestion.summary ||
    parts[0]?.proposedAction !== suggestion.proposedAction
  )
    return null;
  // A saved message still establishes delivery during effect recovery. A vote additionally
  // requires a settled receipt for this exact proposal and a visible destination.
  const canRate =
    chat.get('archivedAt') == null &&
    delivery.status === 'delivered' &&
    Number.isSafeInteger(delivery.attempts) &&
    delivery.attempts > 0 &&
    delivery.createdAt instanceof Date &&
    delivery.createdAt >= suggestion.createdAt &&
    delivery.createdAt <= message.createdAt &&
    delivery.updatedAt >= message.createdAt &&
    payload.watchId === fire.watchId &&
    payload.triggerRef === fire.triggerRef &&
    payload.summary === suggestion.summary &&
    payload.proposedAction === suggestion.proposedAction;
  return { message, canRate };
}

function validEmailFire(fire: Fire, docId: string, agentId: string, asOf: Date) {
  return (
    validId(fire.id) &&
    docId === documentKey(fire.id) &&
    fire.agentId === agentId &&
    validId(fire.watchId) &&
    validId(fire.triggerRef) &&
    fire.triggerRef.startsWith('gmail:') &&
    validId(sourceEventId(fire.triggerRef)) &&
    fire.createdAt instanceof Date &&
    fire.createdAt < asOf
  );
}

async function watchSuggestionEvidence(
  tx: Transaction,
  store: InstallationStore,
  fire: Fire,
  generation: string | null,
  asOf: Date,
) {
  const { agentId } = fire;
  const sourceRef = `watch:${fire.watchId}:${fire.triggerRef}`;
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
    suggestion.createdAt >= asOf
  )
    return null;
  const email = await currentWatchEmail(tx, store, fire, generation);
  if (!email) return null;
  const saved = await savedWatchSuggestion(tx, store, fire, suggestion, asOf);
  const message = saved?.message;
  const task = message?.taskId ? await composeTask(tx, store, fire, message.taskId, asOf) : null;
  const canRate =
    email === true &&
    saved?.canRate &&
    ['active', 'fired', 'expired'].includes(watch.get('status')) &&
    ['pending', 'snoozed', 'accepted', 'dismissed', 'expired'].includes(suggestion.status) &&
    (message?.taskId == null || task?.archived === false);
  return { suggestion, message, task, canRate };
}

// The private record follows the message through pruning and erasure. Deliberately omit
// deliveredAt, momentId and cardId: this is neither a Pulse delivery nor a ranking signal.
async function watchVote(
  tx: Transaction,
  store: InstallationStore,
  fire: Fire,
  message: Records['messages'],
  suggestionId: string,
  asOf: Date,
): Promise<WatchSuggestionObservation['vote']> {
  const snapshot = await tx.get(store.doc('pulseCardRatings', message.id));
  if (!snapshot.exists) return null;
  const row = decodeRecord<Record<string, unknown>>(snapshot.data());
  return row.source === 'watch-suggestion' &&
    row.deliveredAt === undefined &&
    row.momentId === undefined &&
    row.cardId === undefined &&
    row.agentId === fire.agentId &&
    row.fireId === fire.id &&
    row.messageId === message.id &&
    row.conversationId === message.conversationId &&
    row.suggestionId === suggestionId &&
    row.publishedAt instanceof Date &&
    +row.publishedAt === +message.createdAt &&
    row.ratedAt instanceof Date &&
    row.ratedAt >= message.createdAt &&
    row.ratedAt < asOf &&
    isPulseCardVerdict(row.verdict)
    ? row.verdict
    : 'unknown';
}

export class FirestoreWatchSuggestionRatingRepository implements SuggestionRatingRepository {
  constructor(
    private readonly store: InstallationStore,
    private readonly agentId: string,
  ) {}

  read(target: SuggestionRatingTarget): Promise<SuggestionRating[]> {
    return this.apply(target);
  }

  async rate(choice: SuggestionRatingTarget & SuggestionVote): Promise<SuggestionVote | null> {
    if (!isPulseCardVerdict(choice.verdict) || !suggestionUuid.test(choice.suggestionId))
      return null;
    const [saved] = await this.apply(choice, choice);
    return saved?.verdict ? { suggestionId: saved.suggestionId, verdict: saved.verdict } : null;
  }

  private apply(
    { conversationId, messageId }: SuggestionRatingTarget,
    choice?: SuggestionVote,
  ): Promise<SuggestionRating[]> {
    if (!validId(conversationId) || !validId(messageId) || !suggestionUuid.test(messageId))
      return Promise.resolve([]);
    const { store, agentId } = this;
    return store.db.runTransaction(
      async (tx) => {
        const [privacy, notice] = await tx.getAll(
          store.doc('privacyErasureJobs', agentId),
          store.doc('messages', messageId),
          { fieldMask: ['agentId', 'status', 'channelMessageId', 'conversationId'] },
        );
        if (
          !privacy ||
          (privacy.exists &&
            (privacy.get('agentId') !== agentId ||
              privacyErasureIsActive(privacy.get('status')))) ||
          !notice?.exists ||
          notice.get('conversationId') !== conversationId
        )
          return [];
        const channel: unknown = notice.get('channelMessageId');
        if (!validId(channel) || !channel.startsWith('watch-suggest:')) return [];
        const fireId = channel.slice('watch-suggest:'.length);
        if (!suggestionUuid.test(fireId)) return [];
        const [snapshot] = await tx.getAll(store.doc('watchFires', fireId), {
          fieldMask: ['id', 'agentId', 'watchId', 'triggerRef', 'createdAt'],
        });
        if (!snapshot?.exists) return [];
        const fire = decodeRecord<Fire>(snapshot.data());
        const now = store.now();
        const until = new Date(+now + 1);
        if (!validEmailFire(fire, snapshot.id, agentId, until)) return [];
        const evidence = await watchSuggestionEvidence(
          tx,
          store,
          fire,
          privacyErasureGeneration(privacy, agentId),
          until,
        );
        const message = evidence?.message;
        if (
          !evidence?.canRate ||
          !message ||
          message.id !== messageId ||
          message.conversationId !== conversationId
        )
          return [];
        const suggestionId = evidence.suggestion.id;
        if (choice && choice.suggestionId !== suggestionId) return [];
        // A copied message cannot acquire the vote even if its channel lookup is repointed.
        const [matches, notices] = await Promise.all([
          tx.get(
            store
              .collection('watchFires')
              .where('agentId', '==', agentId)
              .where('watchId', '==', fire.watchId)
              .where('triggerRef', '==', fire.triggerRef)
              .select('id')
              .limit(2),
          ),
          tx.get(
            store
              .collection('messages')
              .where('channelMessageId', '==', channel)
              .select('id')
              .limit(2),
          ),
        ]);
        if (
          matches.size !== 1 ||
          matches.docs[0]?.id !== snapshot.id ||
          notices.size !== 1 ||
          notices.docs[0]?.id !== notice.id
        )
          return [];
        const vote = await watchVote(tx, store, fire, message, suggestionId, until);
        if (vote === 'unknown') return [];
        if (choice && choice.verdict !== vote) {
          tx.set(store.doc('pulseCardRatings', messageId), {
            source: 'watch-suggestion',
            agentId,
            fireId,
            messageId,
            conversationId,
            suggestionId,
            publishedAt: message.createdAt,
            ratedAt: now,
            verdict: choice.verdict,
          });
        }
        return [{ suggestionId, verdict: choice?.verdict ?? vote }];
      },
      choice ? undefined : { readOnly: true },
    );
  }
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
        if (!validEmailFire(fire, doc.id, agentId, asOf)) continue;
        const sourceRef = `watch:${fire.watchId}:${fire.triggerRef}`;
        firesBySource.set(sourceRef, firesBySource.has(sourceRef) ? null : fire);
      }
      const rows = await Promise.all(
        [...firesBySource.values()].map(async (fire) => {
          if (!fire) return null;
          const evidence = await watchSuggestionEvidence(tx, store, fire, generation, asOf);
          if (!evidence) return null;
          const { suggestion, message, task, canRate } = evidence;
          return {
            delivered: !!message,
            dismissed:
              !!message &&
              suggestion.status === 'dismissed' &&
              suggestion.updatedAt instanceof Date &&
              suggestion.updatedAt >= message.createdAt &&
              suggestion.updatedAt < asOf,
            vote:
              message && canRate
                ? await watchVote(tx, store, fire, message, suggestion.id, asOf)
                : null,
            cost: task
              ? await readFirestorePublicationCosts(tx, store, {
                  taskId: task.taskId,
                  taskDone: true,
                  noModelDispatch: false,
                })
              : null,
          } satisfies WatchSuggestionObservation;
        }),
      );
      return rows.filter((row) => row !== null);
    },
    { readOnly: true },
  );
}
