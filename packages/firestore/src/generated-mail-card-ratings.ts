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
import type { Transaction } from '@google-cloud/firestore';
import { deliveredMailCard, witnessedMailCard } from './generated-mail-card-dismissals.js';
import { type EmailCardTarget, mailCardVote } from './generated-mail-card-vote.js';
import { privacyErasureGeneration } from './privacy-erasure.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

type Notice = EmailCardTarget & { conversationId: string; messageId: string };
type Rating = { verdict: PulseCardVerdict | null };

async function resolveRating(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  generation: string | null,
  target: Notice,
  now: Date,
  choice?: PulseCardVerdict,
): Promise<Rating | null> {
  const { cardId, revisionId, conversationId, messageId } = target;
  if (
    ![cardId, revisionId, conversationId, messageId].every(
      (id) => typeof id === 'string' && suggestionUuid.test(id),
    )
  )
    return null;
  const [card, doc] = await tx.getAll(
    store.doc('generatedCards', cardId),
    store.doc('messages', messageId),
  );
  if (!card?.exists || !doc?.exists) return null;
  const expires = decodeRecord<unknown>(card.get('expiresAt'));
  if (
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
  const message = decodeRecord<Records['messages'] | undefined>(doc.data());
  if (
    !message ||
    message.id !== messageId ||
    doc.id !== documentKey(message.id) ||
    message.conversationId !== conversationId ||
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
  return verdict === 'unknown' ? null : { verdict };
}

export async function readGeneratedMailCardRating(
  store: InstallationStore,
  agentId: string,
  target: Notice,
): Promise<Rating | null> {
  if (!agentId) return null;
  return store.db.runTransaction(
    async (tx) => {
      const generation = privacyErasureGeneration(
        await tx.get(store.doc('privacyErasureJobs', agentId)),
        agentId,
      );
      return resolveRating(tx, store, agentId, generation, target, store.now());
    },
    { readOnly: true },
  );
}

export async function rateGeneratedMailCard(
  store: InstallationStore,
  agentId: string,
  choice: Notice & { verdict: PulseCardVerdict },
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
      choice.verdict,
    );
    return saved?.verdict ?? null;
  });
}
