import {
  briefingMessageKey,
  isPulseCardVerdict,
  isPulseMailFeedbackReason,
  type PulseCardRatingState,
  type PulseMailFeedbackReceipt,
  type Records,
  rankedMorningRatingCards,
  scheduledBriefingIdentity,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { decodeRecord, type InstallationStore } from './store.js';

type RankedRating = PulseCardRatingState & {
  cardId: string;
  feedback?: PulseMailFeedbackReceipt;
};

export type RankedMorningRatings = {
  source: 'morning-stack';
  agentId: string;
  messageId: string;
  taskId: string;
  deliveredAt: Date;
  cards: RankedRating[];
};

export function prepareRankedMorningRatings(
  agentId: string,
  messageId: string,
  taskId: string,
  parts: readonly unknown[],
  deliveredAt: Date,
) {
  const selected = rankedMorningRatingCards(parts, taskId);
  if (!selected.length) return null;
  const indices = new Set(selected.map(({ index }) => index));
  const binding: RankedMorningRatings = {
    source: 'morning-stack',
    agentId,
    messageId,
    taskId,
    deliveredAt,
    cards: selected.map(({ cardId }) => ({
      cardId,
      verdict: null,
      revision: 0,
      operationId: null,
      ratedAt: null,
    })),
  };
  return {
    binding,
    parts: parts.map((part, index) => {
      if (!indices.has(index)) return part;
      const cardPart = part as { type: string; data: Record<string, unknown> };
      return { ...cardPart, data: { ...cardPart.data, pulseRatingAvailable: true } };
    }),
  };
}

export async function readRankedMorningRatings(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  binding: RankedMorningRatings,
  message: Records['messages'],
) {
  if (
    binding.agentId !== agentId ||
    binding.messageId !== message.id ||
    binding.taskId !== message.taskId ||
    briefingMessageKey(binding.taskId) !== message.id ||
    !(binding.deliveredAt instanceof Date) ||
    !(message.createdAt instanceof Date) ||
    +binding.deliveredAt !== +message.createdAt ||
    message.origin !== 'assistant' ||
    message.role !== 'assistant' ||
    message.hiddenAt != null ||
    !Array.isArray(binding.cards)
  )
    return [];

  const selected = rankedMorningRatingCards(message.parts, binding.taskId).filter(
    ({ available }) => available,
  );
  if (binding.cards.length !== selected.length || !selected.length) return [];
  const taskDoc = await tx.get(store.doc('tasks', binding.taskId));
  const task = decodeRecord<Records['tasks'] | undefined>(taskDoc.data());
  if (
    task?.id !== binding.taskId ||
    task.agentId !== agentId ||
    task.type !== 'scheduled' ||
    task.trust !== 'assistant' ||
    !scheduledBriefingIdentity(task)
  )
    return [];

  return selected.flatMap(({ cardId, kind }, index) => {
    const card = binding.cards[index];
    if (
      card?.cardId !== cardId ||
      (card.verdict !== null && !isPulseCardVerdict(card.verdict)) ||
      !Number.isSafeInteger(card.revision) ||
      card.revision < 0 ||
      (card.feedback &&
        (!isPulseMailFeedbackReason(card.feedback.reason) ||
          typeof card.feedback.operationId !== 'string' ||
          !(card.feedback.savedAt instanceof Date)))
    )
      return [];
    return [{ card, kind, index }];
  });
}
