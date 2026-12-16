import {
  briefingMessageKey,
  checksumV3,
  commitmentDueMomentKey,
  isScheduledMorningStackActivityTask,
  MORNING_COMMITMENT_SECTION,
  type MorningCommitmentRowAction,
  morningCommitmentSourceIds,
  morningCommitmentSourceIsVisible,
  morningPromiseRevision,
  type PulseDeliveryClaim,
  type Records,
  savedMorningStackParts,
  savedOrdinaryMorningCommitmentRatingRows,
} from '@assistant/persistence';
import type { DocumentSnapshot, Transaction } from '@google-cloud/firestore';
import { linkedSuggestionGeneration } from './linked-morning-suggestions.js';
import {
  morningSuggestionEnvelope,
  uniqueMorningPublication,
} from './morning-suggestion-ratings.js';
import { privacyErasureIsActive } from './privacy-erasure.js';
import type { ScheduledCardRatings } from './scheduled-card-ratings.js';
import { decodeRecord, encodeRecord, type InstallationStore } from './store.js';

export function ordinaryRatingRows(parts: unknown, taskId: string): MorningCommitmentRowAction[] {
  if (!Array.isArray(parts)) return [];
  const envelope = savedOrdinaryMorningCommitmentRatingRows(parts, taskId);
  if (!envelope) return [];
  const ids = envelope.marker;
  if (!Array.isArray(ids) || !ids.length || ids.length > 5 || new Set(ids).size !== ids.length)
    return [];
  const rows = envelope.rows.filter(({ cardId }) => ids.includes(cardId));
  return rows.length === ids.length ? rows : [];
}

export async function liveOrdinaryCommitmentRatings(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  entries: readonly { row: MorningCommitmentRowAction; revision?: string }[],
  privacy?: DocumentSnapshot,
) {
  const live = new Set<string>();
  if (!entries.length) return live;
  const erasure = privacy ?? (await tx.get(store.doc('privacyErasureJobs', agentId)));
  if (
    erasure.exists &&
    (erasure.get('agentId') !== agentId || privacyErasureIsActive(erasure.get('status')))
  )
    return live;

  const commitments = await tx.getAll(
    ...entries.map(({ row }) => store.doc('commitments', row.id)),
  );
  const current = entries.flatMap(({ row, revision }, index) => {
    const commitment = decodeRecord<Records['commitments'] | undefined>(commitments[index]?.data());
    if (
      !revision ||
      commitment?.id !== row.id ||
      commitment.agentId !== agentId ||
      commitment.kind !== 'promise' ||
      !(commitment.dueAt instanceof Date) ||
      !Number.isFinite(+commitment.dueAt) ||
      commitment.dueAt.toISOString() !== row.dueAt ||
      !['open', 'stale', 'snoozed', 'resolved'].includes(commitment.status) ||
      morningPromiseRevision(commitment) !== revision
    )
      return [];
    const sourceIds = morningCommitmentSourceIds(commitment);
    return sourceIds.length ? [{ cardId: row.cardId, commitment, sourceIds }] : [];
  });
  if (!current.length) return live;

  const conversationIds = [...new Set(current.map(({ commitment }) => commitment.conversationId))];
  const sourceIds = [...new Set(current.flatMap(({ sourceIds }) => sourceIds))];
  const docs = await tx.getAll(
    ...conversationIds.map((id) => store.doc('conversations', id)),
    ...sourceIds.map((id) => store.doc('messages', id)),
  );
  const conversations = new Map(
    conversationIds.map(
      (id, index) =>
        [id, decodeRecord<Records['conversations'] | undefined>(docs[index]?.data())] as const,
    ),
  );
  const sources = docs
    .slice(conversationIds.length)
    .flatMap((doc) => (doc.exists ? [decodeRecord<Records['messages']>(doc.data())] : []));
  for (const { cardId, commitment } of current) {
    if (
      morningCommitmentSourceIsVisible(
        commitment,
        agentId,
        conversations.get(commitment.conversationId),
        sources,
      )
    )
      live.add(cardId);
  }
  return live;
}

type Publication = Pick<Records['messages'], 'id' | 'conversationId' | 'createdAt' | 'parts'>;
type ScheduledTask = Pick<Records['tasks'], 'id' | 'agentId' | 'externalEventId'>;

// Ordinary promises do not consume the separate Pulse notification. Bind the
// actual saved row to the publication without duplicating its private text.
function publicationProof(
  message: Publication,
  task: ScheduledTask,
  generation: string | null,
  cardId: string,
  sourceRevision: string,
) {
  const stack = savedMorningStackParts(message.parts, task.id);
  if (!Array.isArray(stack?.sections) || message.id !== briefingMessageKey(task.id)) return;
  const section = stack.sections.find(
    (section) => section?.type === 'attention' && section.title === MORNING_COMMITMENT_SECTION,
  );
  if (!Array.isArray(section?.items)) return;
  const item = section.items.find(
    (row: { commitmentAction?: { cardId?: unknown } } | null) =>
      row?.commitmentAction?.cardId === cardId,
  );
  if (!item) return;
  try {
    return checksumV3(
      encodeRecord({
        version: 1,
        generation,
        agentId: task.agentId,
        taskId: task.id,
        occurrence: task.externalEventId,
        messageId: message.id,
        conversationId: message.conversationId,
        publishedAt: message.createdAt,
        sourceRevision,
        item,
      }),
    );
  } catch {
    // An optional witness must never stop the briefing or its rating controls.
    return;
  }
}

export function bindOrdinaryCommitments(
  binding: ScheduledCardRatings,
  message: Publication,
  task: ScheduledTask,
  generation: string | null,
) {
  for (const card of binding.cards) {
    if (!card.ordinaryCommitmentRevision) continue;
    const proof = publicationProof(
      message,
      task,
      generation,
      card.cardId,
      card.ordinaryCommitmentRevision,
    );
    if (proof) card.ordinaryCommitmentProof = proof;
  }
}

export async function verifiedOrdinaryCommitments(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Records['messages'],
  task: Records['tasks'],
  rows: readonly MorningCommitmentRowAction[],
): Promise<PulseDeliveryClaim[]> {
  if (
    !rows.length ||
    !isScheduledMorningStackActivityTask(task) ||
    !morningSuggestionEnvelope(message, task) ||
    !(message.createdAt <= store.now())
  )
    return [];
  const [parent, privacy, chat] = await tx.getAll(
    store.doc('pulseCardRatings', message.id),
    store.doc('privacyErasureJobs', agentId),
    store.doc('conversations', message.conversationId),
  );
  const binding = decodeRecord<ScheduledCardRatings | undefined>(parent?.data());
  if (
    binding?.source !== 'morning-stack' ||
    binding.agentId !== agentId ||
    binding.taskId !== task.id ||
    binding.messageId !== message.id ||
    !(binding.deliveredAt instanceof Date) ||
    +binding.deliveredAt !== +message.createdAt ||
    !Array.isArray(binding.cards) ||
    !privacy ||
    !chat?.exists ||
    chat.get('agentId') !== agentId ||
    chat.get('id') !== message.conversationId ||
    chat.get('channel') !== 'chat' ||
    chat.get('archivedAt') != null
  )
    return [];
  const generation = linkedSuggestionGeneration(privacy, agentId);
  if (generation === undefined) return [];

  const entries = rows.flatMap((row) => {
    const matches = binding.cards.filter((card) => card?.cardId === row.cardId);
    const card = matches[0];
    const revision = card?.ordinaryCommitmentRevision;
    if (
      matches.length !== 1 ||
      !revision ||
      !card?.ordinaryCommitmentProof ||
      card.ordinaryCommitmentProof !==
        publicationProof(message, task, generation, row.cardId, revision)
    )
      return [];
    return [{ row, revision }];
  });
  if (!entries.length || !(await uniqueMorningPublication(tx, store, task.id, message.id)))
    return [];
  const live = await liveOrdinaryCommitmentRatings(tx, store, agentId, entries, privacy);
  return entries.flatMap(({ row }) =>
    live.has(row.cardId)
      ? [
          {
            kind: 'commitment-due',
            momentKey: commitmentDueMomentKey(row.id, new Date(row.dueAt)),
            hasSavedNotice: true,
          },
        ]
      : [],
  );
}

// A reminder in a briefing and a direct Pulse can point to the same promise.
// Keep one verified occurrence, preserving any conflicts with another kind.
export function distinctDueCommitmentClaims(claims: PulseDeliveryClaim[]) {
  const result: PulseDeliveryClaim[] = [];
  const due = new Map<string, number>();
  for (const claim of claims) {
    if (claim.kind === 'commitment-due') {
      const index = due.get(claim.momentKey);
      if (index !== undefined) {
        if (claim.hasSavedNotice) result[index] = claim;
        continue;
      }
      due.set(claim.momentKey, result.length);
    }
    result.push(claim);
  }
  return result;
}
