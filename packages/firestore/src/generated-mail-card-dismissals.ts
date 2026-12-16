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
import type { DocumentSnapshot, Transaction } from '@google-cloud/firestore';
import { firestoreEmailIngestId } from './email-ingest-id.js';
import { mailCardVote } from './generated-mail-card-vote.js';
import { privacyErasureGeneration } from './privacy-erasure.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

/** Read only the identity and visibility of the exact admitted source. */
export async function generatedMailCardSourceIsCurrent(
  tx: Transaction,
  store: InstallationStore,
  work: Records['emailObserverWork'],
  sourceId: string,
) {
  return (await currentGeneratedMailCardSourceId(tx, store, work, sourceId)) !== null;
}

async function currentGeneratedMailCardSourceId(
  tx: Transaction,
  store: InstallationStore,
  work: Records['emailObserverWork'],
  expectedSourceId?: string,
) {
  if (
    work.observerKey !== 'google.email-card' ||
    work.observerVersion !== 1 ||
    work.id !== emailObserverWorkId(work.agentId, work.sourceKey, work.observerKey, 1) ||
    work.status === 'skipped_erased' ||
    (work.sourceKind !== 'message' && work.sourceKind !== 'automated_source')
  )
    return null;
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
  const sourceId: unknown = ingest?.get('admittedSourceId');
  if (
    ingest?.get('agentId') !== work.agentId ||
    ingest.get('channelMessageId') !== work.channelMessageId ||
    typeof sourceId !== 'string' ||
    !sourceId ||
    Buffer.byteLength(sourceId, 'utf8') > 1000 ||
    (expectedSourceId !== undefined && sourceId !== expectedSourceId) ||
    ingest.get('admittedSourceKind') !== work.sourceKind ||
    (ingest.get('ingestMode') !== 'forwarded' &&
      !(ingest.get('ingestMode') === 'direct' && ingest.get('authenticated') === true))
  )
    return null;
  if (work.sourceKind === 'automated_source') {
    if (sourceId !== emailObserverSourceId(work.agentId, work.sourceKey)) return null;
    const [source] = await tx.getAll(store.doc('emailObserverSources', sourceId), {
      fieldMask: ['id', 'agentId', 'sourceKey', 'channelMessageId', 'privacyGeneration'],
    });
    return source?.get('id') === sourceId &&
      source.get('agentId') === work.agentId &&
      source.get('sourceKey') === work.sourceKey &&
      source.get('channelMessageId') === work.channelMessageId &&
      source.get('privacyGeneration') === work.privacyGeneration
      ? sourceId
      : null;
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
    return null;
  const chat = await tx.get(store.doc('conversations', sourceChatId));
  return chat.get('id') === sourceChatId && chat.get('agentId') === work.agentId ? sourceId : null;
}

export async function witnessedMailCard(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  generation: string | null,
  cardId: string,
  knownCard?: DocumentSnapshot,
) {
  const card = knownCard ?? (await tx.get(store.doc('generatedCards', cardId)));
  const publication = generatedMailCardPublication.safeParse(
    decodeRecord(card.get('emailPublication')),
  );
  if (
    !publication.success ||
    card.get('id') !== cardId ||
    card.id !== documentKey(cardId) ||
    card.get('agentId') !== agentId
  )
    return null;
  const { firstRevisionId, observerWorkId, sourceId } = publication.data;
  const [revision, workDoc] = await tx.getAll(
    store.doc('generatedCardRevisions', firstRevisionId),
    store.doc('emailObserverWork', observerWorkId),
    {
      fieldMask: [
        'id',
        'cardId',
        'version',
        'agentId',
        'observerKey',
        'observerVersion',
        'workClass',
        'status',
        'sourceKey',
        'sourceKind',
        'channelMessageId',
        'privacyGeneration',
        'emailCompositionCost',
      ],
    },
  );
  if (
    revision?.get('id') !== firstRevisionId ||
    revision.get('cardId') !== cardId ||
    revision.get('version') !== 1 ||
    !workDoc
  )
    return null;
  const work = currentCardObserver(workDoc, agentId, generation);
  return work && (await currentGeneratedMailCardSourceId(tx, store, work, sourceId))
    ? { ...publication.data, emailCompositionCost: revision.get('emailCompositionCost') as unknown }
    : null;
}

function currentCardObserver(
  workDoc: DocumentSnapshot,
  agentId: string,
  generation: string | null,
) {
  const work = decodeRecord<Records['emailObserverWork'] | undefined>(workDoc.data());
  return work &&
    typeof work.id === 'string' &&
    work.id.length > 0 &&
    workDoc.id === documentKey(work.id) &&
    work.agentId === agentId &&
    work.privacyGeneration === generation &&
    work.observerKey === 'google.email-card' &&
    work.observerVersion === 1 &&
    work.workClass === 'paid_ambiguous' &&
    typeof work.sourceKey === 'string' &&
    work.sourceKey.startsWith('gmail:') &&
    work.sourceKey === work.channelMessageId &&
    work.status !== 'skipped_erased'
    ? work
    : null;
}

type WitnessedMailCard = NonNullable<Awaited<ReturnType<typeof witnessedMailCard>>>;

export async function deliveredMailCard(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  generation: string | null,
  message: Records['messages'],
  cardId: string,
  revisionId: string,
  publication: WitnessedMailCard,
  asOf: Date,
) {
  if (publication.firstRevisionId !== revisionId) return null;
  const { observerWorkId, sourceId, firstDismissal } = publication;
  const key = notificationOutboxDeliveryKey(
    agentId,
    generatedMailCardDeliveryKey(agentId, sourceId),
  );
  const channelId = notificationDashboardMessageId(agentId, key, 'dashboard');
  if (message.channelMessageId !== channelId) return null;
  const outboxId = notificationOutboxLegId(agentId, key, 'dashboard');
  const [channel, outbox, chat] = await tx.getAll(
    store.doc('messageChannelIds', channelId),
    store.doc('notificationOutbox', outboxId),
    store.doc('conversations', message.conversationId),
    {
      fieldMask: [
        'id',
        'agentId',
        'channel',
        'archivedAt',
        'messageId',
        'conversationId',
        'deliveryKey',
        'producerWorkId',
        'producerPrivacyGeneration',
        'adapter',
        'legKey',
        'destination.conversationId',
        'payload.extraParts',
      ],
    },
  );
  const sentPart = readGeneratedMailCardNoticePart(outbox?.get('payload.extraParts'));
  if (
    chat?.get('id') !== message.conversationId ||
    chat.get('agentId') !== agentId ||
    chat.get('channel') !== 'chat' ||
    channel?.get('messageId') !== message.id ||
    channel.get('conversationId') !== message.conversationId ||
    outbox?.get('id') !== outboxId ||
    outbox.get('agentId') !== agentId ||
    outbox.get('deliveryKey') !== key ||
    outbox.get('producerWorkId') !== observerWorkId ||
    (outbox.get('producerPrivacyGeneration') ?? null) !== generation ||
    outbox.get('adapter') !== 'dashboard' ||
    outbox.get('legKey') !== 'dashboard' ||
    outbox.get('destination.conversationId') !== message.conversationId ||
    sentPart?.data.cardId !== cardId ||
    sentPart.data.revisionId !== revisionId
  )
    return null;
  if (
    !firstDismissal ||
    firstDismissal.dismissedAt < message.createdAt ||
    firstDismissal.dismissedAt >= asOf
  )
    return { cardId, dismissed: false, archived: chat.get('archivedAt') != null };
  const [dismissedRevision] = await tx.getAll(
    store.doc('generatedCardRevisions', firstDismissal.revisionId),
    { fieldMask: ['id', 'cardId'] },
  );
  return {
    cardId,
    archived: chat.get('archivedAt') != null,
    dismissed:
      dismissedRevision?.get('id') === firstDismissal.revisionId &&
      dismissedRevision.get('cardId') === cardId,
  };
}

async function mailCardChatCandidates(
  tx: Transaction,
  store: InstallationStore,
  since: Date,
  asOf: Date,
) {
  const snapshot = await tx.get(
    store
      .collection('messages')
      .where('createdAt', '>=', since)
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
    const message = decodeRecord<Records['messages']>(doc.data());
    if (
      typeof message.id !== 'string' ||
      doc.id !== documentKey(message.id) ||
      !message.conversationId ||
      !message.channelMessageId?.startsWith('notification:') ||
      message.role !== 'assistant' ||
      message.origin !== 'assistant' ||
      message.hiddenAt != null ||
      !(message.createdAt instanceof Date)
    )
      return [];
    const part = readGeneratedMailCardNoticePart(message.parts);
    return part ? [{ message, ...part.data }] : [];
  });
  if (candidates.length > briefingCostReadLimit)
    throw new Error('Generated mail card publication read exceeded its bound');
  return candidates;
}

const emptyDismissals = { eligible: 0, dismissed: 0 };

async function readMailCardChat(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  generation: string | null,
  since: Date,
  asOf: Date,
  witness: (id: string) => Promise<WitnessedMailCard | null>,
  includeRatings = false,
) {
  const candidates = await mailCardChatCandidates(tx, store, since, asOf);
  const results = await Promise.all(
    candidates.map(async ({ message, cardId, revisionId }) => {
      const publication = await witness(cardId);
      if (!publication) return null;
      const saved = await deliveredMailCard(
        tx,
        store,
        agentId,
        generation,
        message,
        cardId,
        revisionId,
        publication,
        asOf,
      );
      if (!saved) return null;
      const vote =
        !includeRatings || saved.archived
          ? null
          : await mailCardVote(
              tx,
              store,
              agentId,
              generation,
              message,
              { cardId, revisionId },
              publication.observerWorkId,
              asOf,
            );
      return { ...saved, vote };
    }),
  );
  const distinct = new Map(
    results.flatMap((result) => (result ? [[result.cardId, result] as const] : [])),
  );
  const rows = [...distinct.values()];
  return {
    eligible: distinct.size,
    dismissed: rows.filter((row) => row.dismissed).length,
    useful: rows.filter((row) => row.vote === 'useful').length,
    notUseful: rows.filter((row) => row.vote === 'not_useful').length,
    unverifiedRatings: rows.filter((row) => row.vote === 'unknown').length,
  };
}

export function firestoreGeneratedMailCardDismissals(
  store: InstallationStore,
): ReadGeneratedMailCardDismissals {
  return async (agentId, asOf) =>
    store.db.runTransaction(
      async (tx) => {
        const job = await tx.get(store.doc('privacyErasureJobs', agentId));
        let generation: string | null;
        try {
          generation = privacyErasureGeneration(job, agentId);
        } catch {
          return emptyDismissals;
        }
        const { eligible, dismissed } = await readMailCardChat(
          tx,
          store,
          agentId,
          generation,
          pulseDeliveryWindowStart(asOf),
          asOf,
          (id) => witnessedMailCard(tx, store, agentId, generation, id),
        );
        return { eligible, dismissed };
      },
      { readOnly: true },
    );
}

function cardObserverOutcome(
  work: Records['emailObserverWork'],
): 'observerCap' | 'modelBudget' | 'unresolved' | null {
  if (work.status === 'skipped_budget') return 'observerCap';
  if (work.status === 'retryable_failed' && work.lastErrorCode === 'email_observer_budget_blocked')
    return 'modelBudget';
  if (['pending', 'claimed', 'prepared', 'retryable_failed', 'unknown'].includes(work.status))
    return 'unresolved';
  return null;
}

export async function recentMailCardCandidates(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  since: Date,
  asOf: Date,
) {
  const cards = await tx.get(
    store
      .collection('generatedCards')
      .where('createdAt', '>=', since)
      .where('createdAt', '<', asOf)
      .select('id', 'agentId', 'emailPublication')
      .limit(briefingCostMessageReadLimit + 1),
  );
  if (cards.size > briefingCostMessageReadLimit) return null;
  const candidates = cards.docs.flatMap((card) => {
    const id: unknown = card.get('id');
    return typeof id === 'string' &&
      id.length > 0 &&
      card.get('agentId') === agentId &&
      card.get('emailPublication') &&
      card.id === documentKey(id)
      ? [{ id, card }]
      : [];
  });
  return candidates.length <= briefingCostReadLimit ? candidates : null;
}

export async function firestoreGeneratedMailCardActivity(
  store: InstallationStore,
  agentId: string,
  asOf: Date,
) {
  return store.db.runTransaction(
    async (tx) => {
      const generation = privacyErasureGeneration(
        await tx.get(store.doc('privacyErasureJobs', agentId)),
        agentId,
      );
      const since = pulseDeliveryWindowStart(asOf);
      const [newCards, work] = await Promise.all([
        recentMailCardCandidates(tx, store, agentId, since, asOf),
        tx.get(
          store
            .collection('emailObserverWork')
            .where('updatedAt', '>=', since)
            .where('updatedAt', '<', asOf)
            .select(
              'id',
              'agentId',
              'observerKey',
              'observerVersion',
              'workClass',
              'status',
              'sourceKey',
              'sourceKind',
              'channelMessageId',
              'privacyGeneration',
              'lastErrorCode',
            )
            .limit(briefingCostMessageReadLimit + 1),
        ),
      ]);
      const witnesses = new Map<string, Promise<WitnessedMailCard | null>>();
      const witness = (id: string, knownCard?: DocumentSnapshot) => {
        const checked = witnesses.get(id);
        if (checked) return checked;
        const read = witnessedMailCard(tx, store, agentId, generation, id, knownCard);
        witnesses.set(id, read);
        return read;
      };
      const producedRows = newCards
        ? (await Promise.all(newCards.map(({ id, card }) => witness(id, card)))).filter(
            (row) => row !== null,
          )
        : null;
      const counts = { observerCap: 0, modelBudget: 0, unresolved: 0 };
      const producedWork = new Set(producedRows?.map(({ observerWorkId }) => observerWorkId));
      const produced = producedRows === null ? null : producedWork.size;
      const seenWork =
        work.size <= briefingCostMessageReadLimit && producedRows
          ? work.docs.flatMap((doc) => {
              const row = currentCardObserver(doc, agentId, generation);
              if (!row || producedWork.has(row.id)) return [];
              const outcome = cardObserverOutcome(row);
              return outcome ? [{ row, outcome }] : [];
            })
          : null;
      const available = seenWork !== null && seenWork.length <= briefingCostReadLimit;
      if (available) {
        const verified = await Promise.all(
          seenWork.map(async ({ row, outcome }) =>
            (await currentGeneratedMailCardSourceId(tx, store, row)) ? outcome : null,
          ),
        );
        for (const outcome of verified) if (outcome) counts[outcome]++;
      }
      const chat = await readMailCardChat(
        tx,
        store,
        agentId,
        generation,
        since,
        asOf,
        witness,
        true,
      );
      return { ...chat, produced, observer: available ? counts : null };
    },
    { readOnly: true },
  );
}
