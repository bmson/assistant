import {
  isPulseMailFeedbackReason,
  matchesPulseRatingDelivery,
  type PulseCardRating,
  type PulseCardRatingChoice,
  type PulseCardRatingRepository,
  type PulseCardRatingTarget,
  planPulseCardRatingWithReason,
  pulseMailSource,
  type ReadPulseCardRatings,
  type Records,
} from '@assistant/persistence';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { decodeRecord, documentKey, encodeRecord, type InstallationStore } from './store.js';

export class FirestorePulseCardRatingRepository implements PulseCardRatingRepository {
  constructor(readonly store: InstallationStore) {}

  rating(target: PulseCardRatingTarget, choice?: PulseCardRatingChoice) {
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
          !delivery?.exists
        )
          return null;
        const rating = decodeRecord<PulseCardRating>(delivery.data());
        if (
          rating.agentId !== agentId ||
          rating.messageId !== messageId ||
          rating.cardId !== cardId
        )
          return null;
        const moment = await tx.get(this.store.doc('proactiveMoments', rating.momentId));
        const persisted = moment.exists
          ? decodeRecord<Records['proactiveMoments']>(moment.data())
          : null;
        const savedMessage = decodeRecord<Records['messages']>(message.data());
        if (
          !persisted ||
          persisted.id !== rating.momentId ||
          !matchesPulseRatingDelivery(rating, persisted, savedMessage)
        )
          return null;
        if (choice) await assertPrivacyErasureInactiveInTransaction(tx, this.store, agentId);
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
        const { result, update, newFeedback } = planPulseCardRatingWithReason(
          rating,
          choice,
          feedback,
          this.store.now(),
        );
        if (update) tx.update(ratingRef, encodeRecord(update));
        if (newFeedback)
          tx.create(feedbackRef, encodeRecord({ agentId, cardId, messageId, ...newFeedback }));
        return result;
      },
      choice ? undefined : { readOnly: true },
    );
  }
}

export function firestorePulseCardRatings(store: InstallationStore): ReadPulseCardRatings {
  return ({ agentId, since, until, limit }) =>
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
        const ratings = snapshot.docs.flatMap((doc) => {
          const rating = decodeRecord<PulseCardRating>(doc.data());
          return rating.agentId === agentId &&
            typeof rating.messageId === 'string' &&
            doc.id === documentKey(rating.messageId) &&
            typeof rating.momentId === 'string' &&
            rating.momentId &&
            rating.deliveredAt instanceof Date
            ? [rating]
            : [];
        });
        if (ratings.length === 0) return [];

        const momentIds = new Set(ratings.map(({ momentId }) => momentId));
        if (momentIds.size !== ratings.length) throw new Error('Duplicate Pulse rating delivery');
        const docs = await tx.getAll(
          ...ratings.map(({ momentId }) => store.doc('proactiveMoments', momentId)),
          ...ratings.map(({ messageId }) => store.doc('messages', messageId)),
        );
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
          return [{ kind: moment.kind, verdict: rating.verdict, chatId: message.conversationId }];
        });
        if (deliveries.length === 0) return [];
        const chatIds = [...new Set(deliveries.map(({ chatId }) => chatId))];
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
        return deliveries.flatMap(({ chatId, kind, verdict }) =>
          owned.has(chatId) ? [{ kind, verdict }] : [],
        );
      },
      { readOnly: true },
    );
}
