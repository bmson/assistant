import {
  briefingCostPublication,
  briefingMessageKey,
  isPulseCardVerdict,
  isPulseMailFeedbackReason,
  isScheduledMorningStackActivityTask,
  momentReceiptId,
  morningGiftIdeaKey,
  morningGiftThanksKey,
  newsDigestKind,
  type PulseCardRatingState,
  type PulseMailFeedbackReceipt,
  type Records,
  reminderDeliveryReceiptKey,
  type ScheduledCardRatingSource,
  sameBirthdayGift,
  savedDeliveryNotice,
  savedDeliverySnoozedAt,
  scheduledBriefingIdentity,
  scheduledRatingCards,
  storedBirthdayGiftReference,
  storedGiftThankYouReference,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { readFirestoreBirthdayGift } from './birthday-gift-idea.js';
import { readFirestoreGiftThankYou } from './gift-thank-you.js';
import { resolveFirestoreMorningCalendarChanges } from './morning-calendar-changes.js';
import { privacyErasureIsActive } from './privacy-erasure.js';
import { decodeRecord, type InstallationStore } from './store.js';

type ScheduledRating = PulseCardRatingState & {
  cardId: string;
  feedback?: PulseMailFeedbackReceipt;
};

export type ScheduledCardRatings = {
  source: ScheduledCardRatingSource;
  agentId: string;
  messageId: string;
  taskId: string;
  deliveredAt: Date;
  cards: ScheduledRating[];
};

export function prepareScheduledCardRatings(
  source: ScheduledCardRatings['source'],
  agentId: string,
  messageId: string,
  taskId: string,
  parts: readonly unknown[],
  deliveredAt: Date,
) {
  const selected = scheduledRatingCards(source, parts, taskId);
  if (!selected.length) return null;
  const targets = new Map(selected.map((card) => [card.index, card]));
  const binding: ScheduledCardRatings = {
    source,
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
      const target = targets.get(index);
      if (!target) return part;
      const cardPart = part as { type: string; data: Record<string, unknown> };
      const rating =
        target.kind === newsDigestKind
          ? { newsDigestRatingId: target.cardId }
          : { pulseRatingAvailable: true };
      return { ...cardPart, data: { ...cardPart.data, ...rating } };
    }),
  };
}

async function liveGiftRatingKeys(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Records['messages'],
  keys: readonly string[],
) {
  const idea = storedBirthdayGiftReference(message.parts);
  const thanks = storedGiftThankYouReference(message.parts);
  const ideaKey = idea && morningGiftIdeaKey(idea);
  const thanksKey = thanks && morningGiftThanksKey(thanks);
  const readIdea = idea && ideaKey && keys.includes(ideaKey);
  const readThanks = thanks && thanksKey && keys.includes(thanksKey);
  const live = new Set<string>();
  if (!readIdea && !readThanks) return live;

  const erasure = await tx.get(store.doc('privacyErasureJobs', agentId));
  if (
    erasure.exists &&
    (erasure.get('agentId') !== agentId || privacyErasureIsActive(erasure.get('status')))
  )
    return live;

  const now = store.now();
  const [currentIdea, currentThanks] = await Promise.all([
    readIdea ? readFirestoreBirthdayGift(store, tx, agentId, idea, now, message.id) : null,
    readThanks ? readFirestoreGiftThankYou(store, tx, agentId, now, thanks, message.id) : null,
  ]);
  if (idea && ideaKey && currentIdea && sameBirthdayGift(currentIdea.reference, idea))
    live.add(ideaKey);
  if (thanksKey && currentThanks) live.add(thanksKey);
  return live;
}

export async function readScheduledCardRatings(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  binding: ScheduledCardRatings,
  message: Records['messages'],
) {
  if (
    binding.agentId !== agentId ||
    binding.messageId !== message.id ||
    binding.taskId !== message.taskId ||
    !(binding.deliveredAt instanceof Date) ||
    !(message.createdAt instanceof Date) ||
    +binding.deliveredAt !== +message.createdAt ||
    message.origin !== 'assistant' ||
    message.role !== 'assistant' ||
    message.hiddenAt != null ||
    !Array.isArray(binding.cards)
  )
    return [];

  const selected = scheduledRatingCards(binding.source, message.parts, binding.taskId).filter(
    ({ available }) => available,
  );
  if (binding.cards.length !== selected.length || !selected.length) return [];
  const taskDoc = await tx.get(store.doc('tasks', binding.taskId));
  const task = decodeRecord<Records['tasks'] | undefined>(taskDoc.data());
  if (
    task?.id !== binding.taskId ||
    task.agentId !== agentId ||
    task.type !== 'scheduled' ||
    task.trust !== 'assistant'
  )
    return [];

  if (binding.source === 'morning-stack') {
    if (briefingMessageKey(binding.taskId) !== message.id || !scheduledBriefingIdentity(task))
      return [];
  } else if (binding.source === 'evening-look-ahead') {
    const publication = briefingCostPublication(message, task, agentId);
    if (publication?.kind !== 'evening-look-ahead' || publication.publicationKey !== message.id)
      return [];
  } else {
    const payload = (
      task.trigger as {
        payload?: { scheduleId?: string; occurrenceId?: string; job?: string };
      } | null
    )?.payload;
    if (
      payload?.job !== 'reminder.notify' ||
      !payload.scheduleId ||
      !payload.occurrenceId ||
      task.externalEventId !== payload.occurrenceId
    )
      return [];
    const receipt = await tx.get(
      store.doc(
        'reminderDeliveries',
        reminderDeliveryReceiptKey(payload.scheduleId, payload.occurrenceId),
      ),
    );
    const createdAt = decodeRecord<{ createdAt?: Date } | undefined>(receipt.data())?.createdAt;
    if (
      receipt.get('scheduleId') !== payload.scheduleId ||
      receipt.get('occurrenceId') !== payload.occurrenceId ||
      receipt.get('taskId') !== task.id ||
      receipt.get('messageId') !== message.id ||
      !(createdAt instanceof Date) ||
      +createdAt !== +binding.deliveredAt
    )
      return [];
  }

  const changes = selected.flatMap(({ cardId, kind }) =>
    kind === 'change-digest' ? [cardId] : [],
  );
  const liveChanges = new Set(
    changes.length
      ? (
          await resolveFirestoreMorningCalendarChanges(
            store,
            agentId,
            message.id,
            changes,
            store.now(),
            tx,
          )
        ).map(({ key }) => key)
      : [],
  );
  const conflicts = selected.flatMap(({ cardId, kind }) =>
    kind === 'conflict-proposal' ? [{ cardId, id: momentReceiptId(agentId, cardId) }] : [],
  );
  const receipts = conflicts.length
    ? await tx.getAll(...conflicts.map(({ id }) => store.doc('commitmentDigestMentions', id)))
    : [];
  const savedConflicts = new Set(
    conflicts.flatMap(({ cardId, id }, index) => {
      const row = decodeRecord<Records['commitmentDigestMentions'] | undefined>(
        receipts[index]?.data(),
      );
      return row?.id === id &&
        row.agentId === agentId &&
        row.momentKey === cardId &&
        row.messageId === message.id &&
        row.deliveredAt instanceof Date &&
        +row.deliveredAt === +binding.deliveredAt
        ? [cardId]
        : [];
    }),
  );

  const giftKeys = selected.flatMap(({ cardId }) =>
    cardId.startsWith('morning-gift-idea:') || cardId.startsWith('morning-gift-thanks:')
      ? [cardId]
      : [],
  );
  const liveGifts = giftKeys.length
    ? await liveGiftRatingKeys(tx, store, agentId, message, giftKeys)
    : null;

  return selected.flatMap(({ cardId, kind }, index) => {
    const card = binding.cards[index];
    if (
      card?.cardId !== cardId ||
      (kind === newsDigestKind && !isScheduledMorningStackActivityTask(task)) ||
      (kind === 'change-digest' && !liveChanges.has(cardId)) ||
      (kind === 'conflict-proposal' && !savedConflicts.has(cardId)) ||
      (giftKeys.includes(cardId) && !liveGifts?.has(cardId)) ||
      (card.verdict !== null && !isPulseCardVerdict(card.verdict)) ||
      !Number.isSafeInteger(card.revision) ||
      card.revision < 0 ||
      (card.feedback &&
        (!isPulseMailFeedbackReason(card.feedback.reason) ||
          typeof card.feedback.operationId !== 'string' ||
          !(card.feedback.savedAt instanceof Date)))
    )
      return [];
    const snoozedAt =
      binding.source === 'morning-stack' && kind === 'delivery-today'
        ? savedDeliverySnoozedAt(
            savedDeliveryNotice(message, task, {
              agentId,
              conversationId: message.conversationId,
              messageId: message.id,
              cardId,
            }),
          )
        : undefined;
    return [{ card, kind, index, snoozedAt }];
  });
}
