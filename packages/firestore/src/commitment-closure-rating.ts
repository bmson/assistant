import {
  type commitmentClosedKind,
  isCommitmentClosedGroup,
  isPulseCardVerdict,
  matchesCommitmentClosedReceipt,
  momentReceiptId,
  type PulseCardDismissal,
  type PulseCardRatingState,
  type Records,
  validDismissalOperation,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { privacyErasureGeneration } from './privacy-erasure.js';
import { decodeRecord, type InstallationStore } from './store.js';

export type CommitmentClosureRating = PulseCardRatingState & {
  source: typeof commitmentClosedKind;
  agentId: string;
  conversationId: string;
  messageId: string;
  cardId: string;
  deliveredAt: Date;
  dismissal?: PulseCardDismissal;
};

export async function matchesCommitmentClosureRating(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  binding: CommitmentClosureRating,
  message: Records['messages'],
): Promise<boolean> {
  if (
    binding.agentId !== agentId ||
    binding.messageId !== message.id ||
    binding.conversationId !== message.conversationId ||
    typeof message.conversationId !== 'string' ||
    !message.conversationId ||
    message.hiddenAt != null ||
    message.role !== 'assistant' ||
    message.origin !== 'assistant' ||
    message.taskId != null ||
    typeof binding.cardId !== 'string' ||
    !isCommitmentClosedGroup(binding.cardId) ||
    !(binding.deliveredAt instanceof Date) ||
    !(message.createdAt instanceof Date) ||
    +binding.deliveredAt !== +message.createdAt ||
    !Array.isArray(message.parts)
  )
    return false;

  const cards = message.parts.filter(
    (part) => part?.type === 'data-card' && part.data?.id === binding.cardId,
  );
  const witnesses = message.parts.filter((part) => part?.type === 'data-closure-no-model-dispatch');
  if (
    cards.length !== 1 ||
    cards[0]?.data?.kind !== 'proactive-alert' ||
    cards[0].data.category !== 'commitment' ||
    cards[0].data.pulseRatingAvailable !== true ||
    witnesses.length !== 1 ||
    witnesses[0]?.data?.momentKey !== binding.cardId ||
    witnesses[0]?.data?.publishedAtMs !== +binding.deliveredAt
  )
    return false;

  const unrated =
    binding.verdict === null &&
    binding.revision === 0 &&
    binding.operationId === null &&
    binding.ratedAt === null;
  const rated =
    isPulseCardVerdict(binding.verdict) &&
    Number.isSafeInteger(binding.revision) &&
    binding.revision > 0 &&
    binding.revision <= 2_147_483_647 &&
    validDismissalOperation(binding.operationId) &&
    binding.ratedAt instanceof Date &&
    +binding.ratedAt >= +binding.deliveredAt;
  if (!unrated && !rated) return false;

  const receiptId = momentReceiptId(agentId, binding.cardId);
  const [receiptDoc, fence] = await tx.getAll(
    store.doc('commitmentDigestMentions', receiptId),
    store.doc('privacyErasureJobs', agentId),
  );
  if (!receiptDoc?.exists || !fence) return false;
  const receipt = decodeRecord<Records['commitmentDigestMentions']>(receiptDoc.data());
  if (
    receipt.id !== receiptId ||
    receipt.agentId !== agentId ||
    receipt.momentKey !== binding.cardId ||
    !(receipt.deliveredAt instanceof Date) ||
    !matchesCommitmentClosedReceipt(receipt, message)
  )
    return false;
  try {
    return receiptDoc.get('closureActivityGeneration') === privacyErasureGeneration(fence, agentId);
  } catch {
    return false;
  }
}
