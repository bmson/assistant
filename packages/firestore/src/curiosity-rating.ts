import {
  checksumV3,
  curiosityPublication,
  curiosityPublicationKind,
  isPulseCardVerdict,
  type PulseCardDismissal,
  type PulseCardRatingState,
  type Records,
  type SuggestionRecord,
  suggestionUuid,
  validDismissalOperation,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { pulseObservationGeneration } from './privacy-erasure.js';
import { decodeRecord, type InstallationStore } from './store.js';
import { suggestionIdFor } from './suggestions.js';

export type CuriosityRating = PulseCardRatingState & {
  source: typeof curiosityPublicationKind;
  agentId: string;
  conversationId: string;
  messageId: string;
  taskId: string | null;
  suggestionId: string;
  cardId: string;
  deliveredAt: Date;
  proof: string;
  dismissal?: PulseCardDismissal;
};

// The asked-gap marker is inert and immutable. Bind the question and its
// original marker without copying the question or graph key into feedback.
function proof(marker: SuggestionRecord, message: Records['messages'], generation: string | null) {
  return checksumV3({
    version: 1,
    marker,
    generation,
    messageId: message.id,
    conversationId: message.conversationId,
    taskId: message.taskId,
    deliveredAt: message.createdAt,
    text: message.text,
    parts: message.parts,
  });
}

export function curiosityRating(
  marker: SuggestionRecord,
  message: Records['messages'],
  generation: string | null,
): CuriosityRating {
  return {
    source: curiosityPublicationKind,
    agentId: marker.agentId,
    conversationId: message.conversationId,
    messageId: message.id,
    taskId: message.taskId,
    suggestionId: marker.id,
    cardId: `curiosity:${message.id}`,
    deliveredAt: message.createdAt,
    proof: proof(marker, message, generation),
    verdict: null,
    revision: 0,
    operationId: null,
    ratedAt: null,
  };
}

export async function matchesCuriosityRating(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  binding: CuriosityRating,
  message: Records['messages'],
): Promise<boolean> {
  if (
    binding.source !== curiosityPublicationKind ||
    binding.agentId !== agentId ||
    binding.messageId !== message.id ||
    binding.cardId !== `curiosity:${message.id}` ||
    binding.conversationId !== message.conversationId ||
    typeof message.conversationId !== 'string' ||
    !message.conversationId ||
    Buffer.byteLength(message.conversationId) > 1000 ||
    binding.taskId !== message.taskId ||
    (binding.taskId !== null &&
      (typeof binding.taskId !== 'string' ||
        !binding.taskId ||
        Buffer.byteLength(binding.taskId) > 1000)) ||
    typeof binding.suggestionId !== 'string' ||
    !suggestionUuid.test(binding.suggestionId) ||
    message.hiddenAt != null ||
    message.role !== 'assistant' ||
    message.origin !== 'assistant' ||
    message.channelMessageId != null ||
    typeof message.text !== 'string' ||
    !message.text.trim() ||
    !Array.isArray(message.parts) ||
    !(binding.deliveredAt instanceof Date) ||
    !(message.createdAt instanceof Date) ||
    +binding.deliveredAt !== +message.createdAt
  )
    return false;

  if (!validNoticeVote(binding)) return false;

  const [saved, fence, chat, task] = await tx.getAll(
    store.doc('suggestions', binding.suggestionId),
    store.doc('privacyErasureJobs', agentId),
    store.doc('conversations', message.conversationId),
    ...(binding.taskId ? [store.doc('tasks', binding.taskId)] : []),
  );
  if (
    !saved?.exists ||
    !fence ||
    chat?.get('id') !== message.conversationId ||
    chat.get('agentId') !== agentId ||
    chat.get('channel') !== 'chat' ||
    chat.get('archivedAt') != null ||
    chat.get('archived') === true
  )
    return false;

  // Direct graph jobs have no schedule occurrence. Taskless admission has
  // no parent at all and is still bound to its own exact marker and message.
  if (
    binding.taskId &&
    (task?.get('id') !== binding.taskId ||
      task.get('agentId') !== agentId ||
      task.get('status') !== 'done' ||
      task.get('archivedAt') != null ||
      task.get('type') !== 'scheduled' ||
      task.get('trust') !== 'assistant' ||
      task.get('trigger.source') !== 'schedule' ||
      task.get('trigger.payload.job') !== 'graph.curiosity')
  )
    return false;
  const marker = decodeRecord<SuggestionRecord>(saved.data());
  if (
    marker.id !== binding.suggestionId ||
    marker.agentId !== agentId ||
    marker.conversationId !== message.conversationId ||
    marker.origin !== 'curiosity' ||
    typeof marker.sourceRef !== 'string' ||
    !marker.sourceRef ||
    suggestionIdFor(agentId, marker.sourceRef) !== marker.id ||
    !(marker.createdAt instanceof Date) ||
    +marker.createdAt !== +message.createdAt
  )
    return false;
  const publication = curiosityPublication(agentId, marker.sourceRef, message);
  if (
    !publication ||
    publication.momentKey !== binding.cardId ||
    (publication.noModelDispatchTaskId !== undefined &&
      publication.noModelDispatchTaskId !== binding.taskId)
  )
    return false;
  try {
    return binding.proof === proof(marker, message, pulseObservationGeneration(fence, agentId));
  } catch {
    return false;
  }
}

export function validNoticeVote(binding: PulseCardRatingState & { deliveredAt: Date }) {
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
  return unrated || rated;
}
