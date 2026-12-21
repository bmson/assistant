import {
  commitmentClosedKind,
  commitmentSnoozeReceiptId,
  curiosityPublicationKind,
  isPulseMailFeedbackReason,
  isReasonedCalendarPulseKind,
  isScheduledCardRatingSource,
  matchesPulseRatingDelivery,
  newsDigestKind,
  type PulseCardDismissal,
  type PulseCardRating,
  type PulseCardRatingChoice,
  type PulseCardRatingRepository,
  type PulseCardRatingResult,
  type PulseCardRatingTarget,
  planPulseCardRating,
  planPulseCardRatingWithReason,
  pulseCardVerdictAt,
  pulseMailSource,
  pulseNoticeMessageId,
  type ReadPulseCardRatings,
  type Records,
  readPulseRankingFeedback,
  savedPulseDismissal,
  suggestionUuid,
  validDismissalOperation,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import type { CalendarReconnectRating } from './calendar-reconnect-activity.js';
import {
  type CommitmentClosureRating,
  matchesCommitmentClosureRating,
} from './commitment-closure-rating.js';
import {
  type CuriosityRating,
  matchesCuriosityRating,
  validNoticeVote,
} from './curiosity-rating.js';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import {
  calendarReconnectCandidate,
  verifiedCalendarReconnectPublications,
} from './pulse-deliveries.js';
import { readScheduledCardRatings, type ScheduledCardRatings } from './scheduled-card-ratings.js';
import { decodeRecord, documentKey, encodeRecord, type InstallationStore } from './store.js';

type DirectRating = PulseCardRating & { dismissal?: PulseCardDismissal };

type NoticeRating = CuriosityRating | CalendarReconnectRating;

async function matchesNoticeRating(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  rating: NoticeRating,
  message: Records['messages'],
) {
  if (rating.source === curiosityPublicationKind)
    return matchesCuriosityRating(tx, store, agentId, rating, message);

  const candidate = calendarReconnectCandidate(agentId, message);
  if (
    !candidate ||
    rating.agentId !== agentId ||
    rating.messageId !== message.id ||
    !suggestionUuid.test(message.id) ||
    rating.cardId !== `calendar-reconnect:${message.id}` ||
    rating.conversationId !== candidate.conversationId ||
    rating.taskId !== candidate.taskId ||
    !(rating.deliveredAt instanceof Date) ||
    !(message.createdAt instanceof Date) ||
    +rating.deliveredAt !== +message.createdAt ||
    !validNoticeVote(rating)
  )
    return false;

  const [publication] = await verifiedCalendarReconnectPublications(tx, store, agentId, [
    candidate,
  ]);
  return !!publication && publication.publicationKey === rating.publicationKey;
}

function dismissalEvidence(
  row: { cardId: string; dismissal?: PulseCardDismissal },
  message: Records['messages'],
  agentId: string,
  until: Date,
) {
  if (row.dismissal === undefined) return {};
  const receipt = savedPulseDismissal(
    row.dismissal,
    {
      agentId,
      conversationId: message.conversationId,
      messageId: message.id,
      cardId: row.cardId,
    },
    message.createdAt,
  );
  if (!receipt) return { dismissed: null };
  return +receipt.dismissedAt < +until ? { dismissed: true as const } : {};
}

export class FirestorePulseCardRatingRepository implements PulseCardRatingRepository {
  readonly supportsRankedBriefings = true;

  constructor(readonly store: InstallationStore) {}

  rating(target: PulseCardRatingTarget, choice?: PulseCardRatingChoice) {
    return this.apply(target, choice);
  }

  async dismiss(target: PulseCardRatingTarget, operationId: string) {
    if (!validDismissalOperation(operationId)) return null;
    const result = await this.apply(target, undefined, operationId);
    return result?.dismissal ?? null;
  }

  private apply(
    target: PulseCardRatingTarget,
    choice?: PulseCardRatingChoice,
    dismissId?: string,
  ): Promise<PulseCardRatingResult | null> {
    return this.store.db.runTransaction(
      async (tx) => {
        const { agentId, conversationId, messageId, cardId } = target;
        const ratingRef = this.store.doc('pulseCardRatings', messageId);
        const [conversation, message, delivery] = await tx.getAll(
          this.store.doc('conversations', conversationId),
          this.store.doc('messages', messageId),
          ratingRef,
        );
        if (
          !conversation?.exists ||
          conversation.get('agentId') !== agentId ||
          conversation.get('id') !== conversationId ||
          !message?.exists ||
          message.get('id') !== messageId ||
          message.get('conversationId') !== conversationId ||
          !delivery?.exists ||
          (dismissId && conversation.get('channel') !== 'chat')
        )
          return null;
        const prepare = (row: { dismissal?: PulseCardDismissal }, deliveredAt: Date) => {
          const previous = savedPulseDismissal(row.dismissal, target, deliveredAt);
          if (!dismissId || row.dismissal !== undefined) return { previous };
          const dismissal = { ...target, operationId: dismissId, dismissedAt: this.store.now() };
          const receipt = savedPulseDismissal(dismissal, target, deliveredAt);
          return receipt ? { previous: receipt, write: dismissal } : {};
        };
        if (isScheduledCardRatingSource(delivery.get('source'))) {
          if (conversation.get('channel') !== 'chat') return null;
          const binding = decodeRecord<ScheduledCardRatings>(delivery.data());
          const saved = decodeRecord<Records['messages']>(message.data());
          const cards = await readScheduledCardRatings(
            tx,
            this.store,
            agentId,
            binding,
            saved,
            true,
            cardId,
          );
          const matched = cards.find(({ card }) => card.cardId === cardId);
          if (
            !matched ||
            (choice?.verdict === 'not_useful' && !choice.reason && !matched.card.feedback)
          )
            return null;
          if (choice || dismissId)
            await assertPrivacyErasureInactiveInTransaction(tx, this.store, agentId);
          const { card, index } = matched;
          const { result, update, newFeedback } = planPulseCardRatingWithReason(
            card,
            choice,
            card.feedback,
            this.store.now(),
          );
          const { previous, write } = prepare(card, saved.createdAt);
          if (update || newFeedback || write)
            tx.update(
              ratingRef,
              encodeRecord({
                cards: binding.cards.map((row, position) =>
                  position === index
                    ? {
                        ...row,
                        ...update,
                        ...(newFeedback ? { feedback: newFeedback } : {}),
                        ...(write && { dismissal: write }),
                      }
                    : row,
                ),
              }),
            );
          return previous ? { ...result, dismissal: previous } : result;
        }
        const rating = decodeRecord<DirectRating | CommitmentClosureRating | NoticeRating>(
          delivery.data(),
        );
        if (
          rating.agentId !== agentId ||
          rating.messageId !== messageId ||
          rating.cardId !== cardId
        )
          return null;
        const savedMessage = decodeRecord<Records['messages']>(message.data());
        // These notices are outside the ranking system and have their own publication records.
        if (
          'source' in rating &&
          (rating.source === curiosityPublicationKind || rating.source === 'calendar-reconnect')
        ) {
          if (
            choice?.reason ||
            conversation.get('channel') !== 'chat' ||
            !(await matchesNoticeRating(tx, this.store, agentId, rating, savedMessage))
          )
            return null;
          const { result, update } = planPulseCardRating(rating, choice, this.store.now());
          const { previous, write } = prepare(rating, rating.deliveredAt);
          if (update || write)
            tx.update(ratingRef, encodeRecord({ ...update, ...(write && { dismissal: write }) }));
          return previous ? { ...result, dismissal: previous } : result;
        }
        let needsSavedReason = false;
        if ('source' in rating && rating.source === commitmentClosedKind) {
          if (
            conversation.get('channel') !== 'chat' ||
            !(await matchesCommitmentClosureRating(tx, this.store, agentId, rating, savedMessage))
          )
            return null;
        } else {
          if (!('momentId' in rating) || typeof rating.momentId !== 'string' || !rating.momentId)
            return null;
          const moment = await tx.get(this.store.doc('proactiveMoments', rating.momentId));
          const persisted = moment.exists
            ? decodeRecord<Records['proactiveMoments']>(moment.data())
            : null;
          if (
            !persisted ||
            persisted.id !== rating.momentId ||
            !matchesPulseRatingDelivery(rating, persisted, savedMessage)
          )
            return null;
          if (isReasonedCalendarPulseKind(persisted.kind)) {
            if (conversation.get('channel') !== 'chat') return null;
            needsSavedReason = choice?.verdict === 'not_useful' && !choice.reason;
          }
          if (
            dismissId &&
            (!(savedMessage.createdAt instanceof Date) ||
              +savedMessage.createdAt !== +rating.deliveredAt)
          )
            return null;
          if (choice || dismissId)
            await assertPrivacyErasureInactiveInTransaction(tx, this.store, agentId);
        }
        const boundMail = pulseMailSource(savedMessage) !== undefined;
        if (boundMail && choice?.reason) return null;
        const feedbackRef = this.store.doc('pulseMailFeedback', messageId);
        const snapshot = boundMail ? null : await tx.get(feedbackRef);
        const stored = snapshot?.exists
          ? decodeRecord<Records['pulseMailFeedback']>(snapshot.data())
          : null;
        if (
          stored &&
          (stored.agentId !== agentId || stored.cardId !== cardId || stored.messageId !== messageId)
        )
          return null;
        const feedback =
          stored && isPulseMailFeedbackReason(stored.reason)
            ? { reason: stored.reason, operationId: stored.operationId, savedAt: stored.savedAt }
            : undefined;
        if (
          needsSavedReason &&
          (!feedback ||
            !validDismissalOperation(feedback.operationId) ||
            !(feedback.savedAt instanceof Date) ||
            !(rating.ratedAt instanceof Date) ||
            !(+feedback.savedAt >= +rating.deliveredAt && +feedback.savedAt <= +rating.ratedAt))
        )
          return null;
        const { result, update, newFeedback } = planPulseCardRatingWithReason(
          rating,
          choice,
          feedback,
          this.store.now(),
        );
        const { previous, write } = prepare(rating, rating.deliveredAt);
        if (write) tx.update(ratingRef, encodeRecord({ dismissal: write }));
        if (update) tx.update(ratingRef, encodeRecord(update));
        if (newFeedback)
          tx.create(feedbackRef, encodeRecord({ agentId, cardId, messageId, ...newFeedback }));
        return previous ? { ...result, dismissal: previous } : result;
      },
      choice || dismissId ? undefined : { readOnly: true },
    );
  }
}

export function firestorePulseCardRatings(store: InstallationStore): ReadPulseCardRatings {
  return ({ agentId, since, until, limit, source }) =>
    store.db.runTransaction(
      async (tx) => {
        const snapshot = await tx.get(
          store
            .collection('pulseCardRatings')
            .where('agentId', '==', agentId)
            .where('deliveredAt', '>=', since)
            .where('deliveredAt', '<', until)
            .limit(limit),
        );
        if (snapshot.size >= limit) throw new Error('Pulse rating read exceeded its bound');
        const scheduled = snapshot.docs.flatMap((doc) => {
          const surface = doc.get('source');
          if (
            source === 'pulse' ||
            !isScheduledCardRatingSource(surface) ||
            (source && surface !== source)
          )
            return [];
          const binding = decodeRecord<ScheduledCardRatings>(doc.data());
          return typeof binding.messageId === 'string' && doc.id === documentKey(binding.messageId)
            ? [binding]
            : [];
        });
        const notices = source
          ? []
          : snapshot.docs.flatMap<CommitmentClosureRating | NoticeRating>((doc) => {
              if (
                doc.get('source') === curiosityPublicationKind ||
                doc.get('source') === 'calendar-reconnect'
              ) {
                const rating = decodeRecord<NoticeRating>(doc.data());
                return typeof rating.messageId === 'string' &&
                  suggestionUuid.test(rating.messageId) &&
                  doc.id === documentKey(rating.messageId)
                  ? [rating]
                  : [];
              }
              if (doc.get('source') !== commitmentClosedKind) return [];
              const rating = decodeRecord<CommitmentClosureRating>(doc.data());
              return typeof rating.cardId === 'string' &&
                rating.messageId === pulseNoticeMessageId(agentId, rating.cardId) &&
                doc.id === documentKey(rating.messageId)
                ? [rating]
                : [];
            });
        const ratings = snapshot.docs.flatMap((doc) => {
          if (
            source === 'morning-stack' ||
            isScheduledCardRatingSource(doc.get('source')) ||
            doc.get('source') === commitmentClosedKind ||
            doc.get('source') === 'calendar-reconnect' ||
            doc.get('source') === curiosityPublicationKind
          )
            return [];
          const rating = decodeRecord<DirectRating>(doc.data());
          return rating.agentId === agentId &&
            typeof rating.messageId === 'string' &&
            doc.id === documentKey(rating.messageId) &&
            typeof rating.momentId === 'string' &&
            rating.momentId &&
            rating.deliveredAt instanceof Date
            ? [rating]
            : [];
        });
        const momentIds = new Set(ratings.map(({ momentId }) => momentId));
        if (momentIds.size !== ratings.length) throw new Error('Duplicate Pulse rating delivery');
        const refs = [
          ...ratings.map(({ momentId }) => store.doc('proactiveMoments', momentId)),
          ...ratings.map(({ messageId }) => store.doc('messages', messageId)),
          ...scheduled.map(({ messageId }) => store.doc('messages', messageId)),
          ...notices.map(({ messageId }) => store.doc('messages', messageId)),
        ];
        if (!refs.length) return [];
        const docs = await tx.getAll(...refs);
        const deliveries = ratings.flatMap((rating, i) => {
          const momentDoc = docs[i];
          const messageDoc = docs[i + ratings.length];
          const moment = momentDoc?.exists
            ? decodeRecord<Records['proactiveMoments']>(momentDoc.data())
            : null;
          const message = messageDoc?.exists
            ? decodeRecord<Records['messages']>(messageDoc.data())
            : null;
          if (
            !moment ||
            moment.id !== rating.momentId ||
            !(moment.deliveredAt instanceof Date) ||
            !message ||
            message.id !== rating.messageId ||
            !(message.createdAt instanceof Date) ||
            message.createdAt.getTime() !== rating.deliveredAt.getTime() ||
            typeof message.conversationId !== 'string' ||
            !message.conversationId ||
            !matchesPulseRatingDelivery(rating, moment, message)
          )
            return [];
          return [{ rating, kind: moment.kind, message }];
        });
        const rated = await Promise.all(
          scheduled.map(async (binding, i) => {
            const message = decodeRecord<Records['messages'] | undefined>(
              docs[2 * ratings.length + i]?.data(),
            );
            if (!message?.conversationId) return [];
            const cards = await readScheduledCardRatings(
              tx,
              store,
              agentId,
              binding,
              message,
              source !== 'morning-stack',
            );
            return cards.flatMap(({ card, kind, snoozedAt }) => {
              if (source && kind === newsDigestKind) return [];
              const chatId = message.conversationId;
              const verdict = pulseCardVerdictAt(card, message.createdAt, until);
              if (source !== 'morning-stack' || verdict !== null)
                return [
                  {
                    chatId,
                    feedback: {
                      kind,
                      verdict,
                      ...(!source && dismissalEvidence(card, message, agentId, until)),
                    },
                  },
                ];
              if (snoozedAt !== undefined && snoozedAt >= +message.createdAt && snoozedAt < +until)
                return [{ chatId, feedback: { kind, verdict: null, snoozed: true as const } }];
              return [];
            });
          }),
        );
        const noticeFeedback = await Promise.all(
          notices.map(async (rating, i) => {
            const message = decodeRecord<Records['messages'] | undefined>(
              docs[2 * ratings.length + scheduled.length + i]?.data(),
            );
            if (
              !message ||
              !(rating.source === commitmentClosedKind
                ? await matchesCommitmentClosureRating(tx, store, agentId, rating, message)
                : await matchesNoticeRating(tx, store, agentId, rating, message))
            )
              return [];
            return [
              {
                chatId: message.conversationId,
                feedback: {
                  kind: rating.source,
                  verdict: pulseCardVerdictAt(rating, rating.deliveredAt, until),
                  ...dismissalEvidence(rating, message, agentId, until),
                },
              },
            ];
          }),
        );
        const otherFeedback = [...rated.flat(), ...noticeFeedback.flat()];
        const chatIds = [
          ...new Set([
            ...deliveries.map(({ message }) => message.conversationId),
            ...otherFeedback.map(({ chatId }) => chatId),
          ]),
        ];
        if (!chatIds.length) return [];
        const chats = await tx.getAll(...chatIds.map((id) => store.doc('conversations', id)));
        const owned = new Set(
          chatIds.filter((id, i) => {
            const chat = chats[i];
            return (
              chat?.get('id') === id &&
              chat.get('agentId') === agentId &&
              chat.get('channel') === 'chat'
            );
          }),
        );
        const visible = deliveries.filter(({ message }) => owned.has(message.conversationId));
        if (source !== 'pulse')
          return [
            ...visible.map(({ rating, kind, message }) => ({
              ...(!source && dismissalEvidence(rating, message, agentId, until)),
              kind,
              verdict: pulseCardVerdictAt(rating, rating.deliveredAt, until),
            })),
            ...otherFeedback.flatMap(({ chatId, feedback }) =>
              owned.has(chatId) ? [feedback] : [],
            ),
          ];
        return readPulseRankingFeedback(visible, until, async (targets) => {
          const ids = targets.map(({ id, operationId }) =>
            commitmentSnoozeReceiptId(id, operationId),
          );
          const snapshots = await tx.getAll(
            ...targets.map(({ id }) => store.doc('commitments', id)),
            ...ids.map((id) => store.doc('commitmentSnoozeReceipts', id)),
          );
          const receipts = new Map<string, unknown>();
          for (const [i, { id, operationId }] of targets.entries()) {
            const source = snapshots[i];
            const saved = snapshots[targets.length + i];
            if (source?.get('id') !== id || source.get('agentId') !== agentId) continue;
            if (!saved?.exists)
              receipts.set(operationId, source.get('notificationSnoozeReceipts')?.[operationId]);
            else if (
              saved.get('id') === ids[i] &&
              saved.get('agentId') === agentId &&
              saved.get('commitmentId') === id &&
              saved.get('operationId') === operationId
            )
              receipts.set(operationId, saved.get('receipt'));
          }
          return receipts;
        });
      },
      { readOnly: true },
    );
}
