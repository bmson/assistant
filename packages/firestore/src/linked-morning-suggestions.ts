import {
  briefingMessageKey,
  checksumV3,
  householdHandoffRecord,
  isScheduledSuggestionMessage,
  type Records,
  type ScheduledSuggestionKind,
  type ScheduledSuggestionTarget,
  sameBirthdayGift,
  scheduledSuggestionDisposition,
  storedBirthdayGiftReference,
  suggestionUuid,
} from '@assistant/persistence';
import type { DocumentSnapshot, Transaction } from '@google-cloud/firestore';
import { readFirestoreBirthdayGift } from './birthday-gift-idea.js';
import { maxSuggestions } from './morning-suggestion-publications.js';
import { privacyErasureIsActive } from './privacy-erasure.js';
import { decodeRecord, encodeRecord, type InstallationStore } from './store.js';
import { suggestionIdFor } from './suggestions.js';

type Message = Records['messages'];
type Suggestion = Records['suggestions'];
type Task = Records['tasks'];

type LinkedPublication = {
  version: 1;
  kind: ScheduledSuggestionKind;
  messageId: string;
  deadlineMs: number;
  proof: string;
};

// Match the same owner-notice privacy fence the publisher checked. A completed
// erasure must invalidate older proposals even if the documents are restored.
export function linkedSuggestionGeneration(privacy: DocumentSnapshot, agentId: string) {
  if (!privacy.exists) return null;
  const generation: unknown = privacy.get('generation');
  return privacy.get('agentId') === agentId &&
    !privacyErasureIsActive(privacy.get('status')) &&
    typeof generation === 'string' &&
    generation &&
    generation.length <= 100
    ? generation
    : undefined;
}

// Handoff records intentionally have a generic summary. Bind the actual displayed
// part and its authority privately, without copying a driver, route or gift note.
// A snooze can extend the decision window but cannot extend the original proof.
export function linkedMorningPublication(
  message: Message,
  task: Task,
  suggestion: Suggestion,
  kind: ScheduledSuggestionKind,
  source: unknown,
  generation: string | null,
  deadlineMs = +suggestion.expiresAt,
): LinkedPublication | undefined {
  if (
    !source ||
    !Array.isArray(message.parts) ||
    !isScheduledSuggestionMessage(message, task, suggestion.agentId) ||
    message.id !== briefingMessageKey(task.id) ||
    !Number.isFinite(deadlineMs) ||
    deadlineMs <= +message.createdAt
  )
    return;
  const proposals = message.parts.filter((part) => part?.type === 'suggestion');
  if (proposals.length > maxSuggestions) return;
  const matching = proposals.filter((part) => part.suggestionId === suggestion.id);
  if (matching.length !== 1) return;
  try {
    const proof = checksumV3(
      encodeRecord({
        version: 1,
        kind,
        generation,
        source,
        deadlineMs,
        agentId: suggestion.agentId,
        taskId: task.id,
        occurrence: task.externalEventId,
        messageId: message.id,
        conversationId: message.conversationId,
        publishedAt: message.createdAt,
        suggestionId: suggestion.id,
        sourceRef: suggestion.sourceRef,
        summary: suggestion.summary,
        proposedAction: suggestion.proposedAction,
        part: matching[0],
      }),
    );
    return { version: 1, kind, messageId: message.id, deadlineMs, proof };
  } catch {
    // Missing optional rating evidence must not block delivery.
    return;
  }
}

type ProofPurpose = 'feedback' | 'publication';

async function matchesProof(
  tx: Transaction,
  store: InstallationStore,
  message: Message,
  task: Task,
  suggestion: Suggestion & { linkedMorningPublication?: LinkedPublication },
  target: ScheduledSuggestionTarget,
  generation: string | null,
  purpose: ProofPurpose,
) {
  const saved = suggestion.linkedMorningPublication;
  // A delivery survives its decision deadline. Still fetch the current source
  // and compare it with the original witness, including sharing and generation.
  const at = purpose === 'publication' ? message.createdAt : store.now();
  if (
    saved?.version !== 1 ||
    saved.kind !== target.kind ||
    saved.messageId !== message.id ||
    !suggestionUuid.test(task.id) ||
    !Number.isSafeInteger(saved.deadlineMs) ||
    saved.deadlineMs <= +at ||
    !(suggestion.expiresAt instanceof Date) ||
    !(+suggestion.expiresAt >= saved.deadlineMs) ||
    (!['pending', 'snoozed', 'accepted', 'dismissed'].includes(suggestion.status) &&
      !(purpose === 'publication' && suggestion.status === 'expired')) ||
    suggestion.id !== suggestionIdFor(suggestion.agentId, target.sourceRef)
  )
    return false;
  const agentId = suggestion.agentId;
  let source: unknown;
  if (target.kind === 'household-handoff') {
    const plan = householdHandoffRecord.safeParse(
      (await tx.get(store.doc('householdHandoffs', agentId))).data(),
    );
    if (
      !plan.success ||
      plan.data.agentId !== agentId ||
      !plan.data.plan?.sharing ||
      Date.parse(plan.data.plan.availabilityEnd) <= +at
    )
      return false;
    source = plan.data;
  } else {
    const gift = storedBirthdayGiftReference(message.parts);
    if (!gift) return false;
    const current = await readFirestoreBirthdayGift(store, tx, agentId, gift, at, message.id);
    if (!current || !sameBirthdayGift(current.reference, gift)) return false;
    source = gift;
  }
  const verified = linkedMorningPublication(
    message,
    task,
    suggestion,
    target.kind,
    source,
    generation,
    saved.deadlineMs,
  );
  return !!verified && verified.proof === saved.proof;
}

// The historical dismissal cohort has a weaker contract than voting. Preserve
// its counts when new authority is missing, revoked or temporarily unavailable.
export async function linkedMorningSuggestions(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Message,
  task: Task,
  targets: readonly ScheduledSuggestionTarget[],
  until: Date,
  generation: string | null | undefined,
  purpose: ProofPurpose = 'feedback',
) {
  const rows = await Promise.all(
    targets.map(async (target) => {
      const [snapshot, receipt] = await tx.getAll(
        store.doc('suggestions', target.suggestionId),
        ...(target.kind === 'birthday-gift-plan'
          ? [store.doc('maintenanceCursors', target.sourceRef)]
          : []),
      );
      const suggestion = decodeRecord<
        (Suggestion & { linkedMorningPublication?: LinkedPublication }) | undefined
      >(snapshot?.data());
      if (!suggestion) return [];
      const cursor = decodeRecord<Records['maintenanceCursors'] | undefined>(receipt?.data());
      if (
        purpose === 'publication' &&
        target.kind === 'birthday-gift-plan' &&
        (!(cursor?.updatedAt instanceof Date) || +cursor.updatedAt !== +message.createdAt)
      )
        return [];
      const [link] = scheduledSuggestionDisposition(
        target,
        message,
        agentId,
        suggestion,
        until,
        cursor,
      );
      if (!link) return [];
      const verified =
        generation !== undefined &&
        (await matchesProof(
          tx,
          store,
          message,
          task,
          suggestion,
          target,
          generation,
          purpose,
        ).catch(() => false));
      return [
        {
          ...link,
          suggestionId: target.suggestionId,
          canRate: purpose === 'feedback' && verified,
          verifiedPublication: purpose === 'publication' && verified,
        },
      ];
    }),
  );
  return rows.flat();
}
