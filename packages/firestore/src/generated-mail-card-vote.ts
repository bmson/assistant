import { isPulseCardVerdict, type PulseCardVerdict, type Records } from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

export type EmailCardTarget = { cardId: string; revisionId: string };

// The private receipt follows the notice through pruning and erasure. It has
// no Pulse delivery, ranking fields or email content.
export async function mailCardVote(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  generation: string | null,
  message: Records['messages'],
  target: EmailCardTarget,
  observerWorkId: string,
  asOf: Date,
  choice?: PulseCardVerdict,
): Promise<PulseCardVerdict | null | 'unknown'> {
  const ref = store.doc('pulseCardRatings', message.id);
  const [snapshot, notices] = await Promise.all([
    tx.get(ref),
    tx.get(
      store
        .collection('messages')
        .where('channelMessageId', '==', message.channelMessageId)
        .select('id')
        .limit(2),
    ),
  ]);
  if (notices.size !== 1 || notices.docs[0]?.id !== documentKey(message.id)) return 'unknown';
  const row = decodeRecord<Record<string, unknown> | undefined>(snapshot.data());
  let prior: PulseCardVerdict | null = null;
  if (row) {
    if (
      row.source !== 'generated-email-card' ||
      row.deliveredAt !== undefined ||
      row.momentId !== undefined ||
      row.cardId !== undefined ||
      row.agentId !== agentId ||
      row.generation !== generation ||
      row.messageId !== message.id ||
      row.conversationId !== message.conversationId ||
      row.generatedCardId !== target.cardId ||
      row.revisionId !== target.revisionId ||
      row.observerWorkId !== observerWorkId ||
      !(row.publishedAt instanceof Date) ||
      +row.publishedAt !== +message.createdAt ||
      !(row.ratedAt instanceof Date) ||
      !(row.ratedAt >= message.createdAt && row.ratedAt < asOf) ||
      !isPulseCardVerdict(row.verdict)
    )
      return 'unknown';
    prior = row.verdict;
  }
  if (choice && prior !== choice) {
    tx.set(ref, {
      source: 'generated-email-card',
      agentId,
      generation,
      observerWorkId,
      generatedCardId: target.cardId,
      revisionId: target.revisionId,
      messageId: message.id,
      conversationId: message.conversationId,
      publishedAt: message.createdAt,
      ratedAt: new Date(+asOf - 1),
      verdict: choice,
    });
  }
  return choice ?? prior;
}
