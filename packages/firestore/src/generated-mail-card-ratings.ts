import {
  generatedMailCardDeliveryKey,
  isPulseCardVerdict,
  notificationDashboardMessageId,
  notificationOutboxDeliveryKey,
  type PulseCardVerdict,
  type Records,
  readGeneratedMailCardNoticePart,
  suggestionUuid,
} from '@assistant/persistence';
import type { DocumentSnapshot, Transaction } from '@google-cloud/firestore';
import { deliveredMailCard, witnessedMailCard } from './generated-mail-card-dismissals.js';
import { type EmailCardTarget, mailCardVote } from './generated-mail-card-vote.js';
import { privacyErasureGeneration } from './privacy-erasure.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

type Rating = EmailCardTarget & { verdict: PulseCardVerdict | null };

async function resolveRating(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  generation: string | null,
  target: EmailCardTarget,
  now: Date,
  knownCard?: DocumentSnapshot,
  choice?: PulseCardVerdict,
): Promise<Rating | null> {
  const { cardId, revisionId } = target;
  if (!suggestionUuid.test(cardId) || !suggestionUuid.test(revisionId)) return null;
  const card = knownCard ?? (await tx.get(store.doc('generatedCards', cardId)));
  const expires = decodeRecord<unknown>(card.get('expiresAt'));
  if (
    !card.exists ||
    card.get('agentId') !== agentId ||
    card.get('status') !== 'active' ||
    card.get('dismissedAt') != null ||
    (expires != null && (!(expires instanceof Date) || !(expires > now))) ||
    card.get('currentRevisionId') !== revisionId ||
    card.get('emailPublication.firstRevisionId') !== revisionId
  )
    return null;
  const publication = await witnessedMailCard(tx, store, agentId, generation, cardId, card);
  if (!publication || publication.firstDismissal) return null;
  const key = notificationOutboxDeliveryKey(
    agentId,
    generatedMailCardDeliveryKey(agentId, publication.sourceId),
  );
  const channel = notificationDashboardMessageId(agentId, key, 'dashboard');
  const ref = await tx.get(store.doc('messageChannelIds', channel));
  const messageId: unknown = ref.get('messageId');
  if (typeof messageId !== 'string' || !messageId) return null;
  const doc = await tx.get(store.doc('messages', messageId));
  const message = decodeRecord<Records['messages'] | undefined>(doc.data());
  if (
    !message ||
    message.id !== messageId ||
    doc.id !== documentKey(message.id) ||
    !message.conversationId ||
    message.channelMessageId !== channel ||
    message.role !== 'assistant' ||
    message.origin !== 'assistant' ||
    message.hiddenAt != null ||
    !(message.createdAt instanceof Date) ||
    !(message.createdAt <= now)
  )
    return null;
  const marker = readGeneratedMailCardNoticePart(message.parts);
  if (marker?.data.cardId !== cardId || marker.data.revisionId !== revisionId) return null;
  const until = new Date(+now + 1);
  const notice = await deliveredMailCard(
    tx,
    store,
    agentId,
    generation,
    message,
    cardId,
    revisionId,
    publication,
    until,
  );
  if (!notice || notice.archived) return null;
  const verdict = await mailCardVote(
    tx,
    store,
    agentId,
    generation,
    message,
    target,
    publication.observerWorkId,
    until,
    choice,
  );
  return verdict === 'unknown' ? null : { cardId, revisionId, verdict };
}

export async function firestoreGeneratedMailCardRatings(
  store: InstallationStore,
  agentId: string,
  targets: readonly EmailCardTarget[],
): Promise<Rating[]> {
  if (!agentId || !targets.length || targets.length > 200) return [];
  return store.db.runTransaction(
    async (tx) => {
      const generation = privacyErasureGeneration(
        await tx.get(store.doc('privacyErasureJobs', agentId)),
        agentId,
      );
      const now = store.now();
      const valid = targets.filter(
        (t) => suggestionUuid.test(t.cardId) && suggestionUuid.test(t.revisionId),
      );
      if (!valid.length) return [];
      const cards = await tx.getAll(...valid.map((t) => store.doc('generatedCards', t.cardId)), {
        fieldMask: [
          'id',
          'agentId',
          'status',
          'dismissedAt',
          'expiresAt',
          'currentRevisionId',
          'emailPublication',
        ],
      });
      const ratings = await Promise.all(
        valid.map((target, index) =>
          resolveRating(tx, store, agentId, generation, target, now, cards[index]),
        ),
      );
      return ratings.filter((row): row is Rating => row !== null);
    },
    { readOnly: true },
  );
}

export async function rateGeneratedMailCard(
  store: InstallationStore,
  agentId: string,
  choice: EmailCardTarget & { verdict: PulseCardVerdict },
): Promise<PulseCardVerdict | null> {
  if (!agentId || !isPulseCardVerdict(choice.verdict)) return null;
  return store.db.runTransaction(async (tx) => {
    const generation = privacyErasureGeneration(
      await tx.get(store.doc('privacyErasureJobs', agentId)),
      agentId,
    );
    const saved = await resolveRating(
      tx,
      store,
      agentId,
      generation,
      choice,
      store.now(),
      undefined,
      choice.verdict,
    );
    return saved?.verdict ?? null;
  });
}
